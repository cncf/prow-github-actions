import type { Octokit } from '@octokit/rest'
import type { ResolvedTide } from '../utils/config'
import type { Context } from '../utils/context'
import type { LgtmSettings } from './lgtmBinding'

import { platform } from '../platform'
import { createCommentOnce } from '../utils/comments'
import { loadProwConfig, resolveTide } from '../utils/config'
import { meetsMergeGate } from '../utils/mergeGate'
import { dequeue, enqueue, enqueuedByBot, queueState } from '../utils/mergeQueue'
import { newOctokitFromInputs } from '../utils/octokit'
import { branchHasOwners, repoHasOwners } from '../utils/owners'
import { pullRequestsForSha } from '../utils/pulls'
import { sleep } from '../utils/sleep'
import { tokenLogin } from './approveReview'
import { defaultLgtmSettings, hasLgtmLabel, isLgtmBound, lgtmSettings, shortSha, stripStaleLgtm } from './lgtmBinding'

export interface Mergeability {
  /** GitHub's `mergeable_state`: clean, has_hooks, unstable, blocked, behind, dirty, draft or unknown */
  state: string
  mergeable: boolean | null
  labels: string[]
  draft: boolean
  locked: boolean
  merged: boolean
  state_open: boolean
  sha: string
  /** the base branch name, whose OWNERS files decide the gate's default */
  base: string
  /** the head lives in another repository */
  fork: boolean
}

export interface EvaluateOptions {
  /** evaluate each pull request once per run: the scheduled jobs pass it, since `sweep` and `lgtm` overlap */
  once?: boolean
}

/** the resolved tide configuration, or how to resolve it once the pull request's base branch is known */
export type TideSource = ResolvedTide | ((base: string) => Promise<ResolvedTide>)

export type MergeResult = 'merged' | 'enqueued' | 'skipped' | 'failed'

export type MergeOutcome = { result: 'merged' } | { result: 'failed', message: string, status?: number }

export type MergeVerdict
  = { result: 'merged' }
    | { result: 'enqueued', position?: number }
    | { result: 'skipped', reason: string }
    | { result: 'failed', message: string }

/** the verdicts that count as success: the pull request is merged, or handed to GitHub's merge queue */
export const successfulResults: ReadonlySet<MergeResult> = new Set<MergeResult>(['merged', 'enqueued'])

export interface FetchMergeabilityOptions {
  /** called before each wait; returning false stops retrying an unknown state  */
  retryIf: (pr: Mergeability) => boolean
  /** the read of the pull request made moments ago; re-read only while its state is unknown */
  initial: Mergeability
}

// GitHub computes mergeability lazily: the first GET after a push starts the job and answers
// `unknown`, so poll with backoff (7 s in total) before giving up on this event
export const unknownRetryDelaysMs = [1000, 2000, 4000]

// `has_hooks` is `clean` with a pending non-required pre-receive hook
const mergeableStates = new Set(['clean', 'has_hooks'])
// in a merge queue only conflicts and drafts are ours to refuse; required checks, `behind` and `unstable` are the queue's
const queueRefusedStates = new Set(['dirty', 'draft'])

// `synchronize` is left out on purpose: a push removes lgtm (the lgtm PR job) and must not merge
const pullRequestActions = new Set(['labeled', 'unlabeled', 'reopened', 'ready_for_review', 'edited'])
const reviewActions = new Set(['submitted', 'dismissed'])
// a suite or status that ended this way cannot have made the pull request more mergeable
const hopelessConclusions = new Set(['failure', 'cancelled', 'timed_out', 'action_required', 'error', 'pending'])
/**
 * fetchMergeability starts from `options.initial` and, while GitHub reports
 * the mergeability as `unknown`, re-reads the pull request after growing waits. A state that
 * is still unknown after the last wait is returned as is.
 *
 * @param octokit - a hydrated github client
 * @param context - the github context of the current action event
 * @param number - the pull request number
 * @param options - see FetchMergeabilityOptions
 */
export async function fetchMergeability(
  octokit: Octokit,
  context: Context,
  number: number,
  options: FetchMergeabilityOptions,
): Promise<Mergeability> {
  const { retryIf } = options

  let pr = options.initial
  for (const delay of unknownRetryDelaysMs) {
    if (!isUnknown(pr) || !retryIf(pr)) {
      return pr
    }
    platform().log.debug(`mergeability of pr #${number} is not computed yet, retrying in ${delay}ms`)
    await sleep(delay)
    pr = await getPull(octokit, context, number)
  }

  if (isUnknown(pr)) {
    platform().log.info(`mergeability of pr #${number} is still unknown after ${unknownRetryDelaysMs.length} retries`)
  }
  return pr
}

/**
 * mergeOnce is the single `PUT /pulls/{n}/merge` call site shared by the
 * cron and the event handlers. The merge is pinned to `sha`, the head the
 * caller verified: GitHub refuses with 409 when the head moved since. A
 * refused merge is returned, not thrown.
 *
 * @param octokit - a hydrated github client
 * @param context - the github context of the current action event
 * @param number - the pull request number
 * @param tide - the resolved tide configuration
 * @param sha - the head commit the merge must apply to
 */
export async function mergeOnce(octokit: Octokit, context: Context, number: number, tide: ResolvedTide, sha: string): Promise<MergeOutcome> {
  try {
    await octokit.pulls.merge({
      ...context.repo,
      pull_number: number,
      merge_method: tide.merge_method,
      sha,
    })
    return { result: 'merged' }
  }
  catch (e) {
    const status = typeof e === 'object' && e !== null && 'status' in e && typeof e.status === 'number' ? e.status : undefined
    return { result: 'failed', message: e instanceof Error ? e.message : String(e), status }
  }
}

/**
 * evaluateMerge evaluates one pull request in three steps, in this order:
 * the tide label gate, the lgtm binding (an `lgtm` label counts only while
 * the head commit carries the `prow/lgtm` status; a stale one is stripped
 * with an explanatory comment) and GitHub's own mergeability, of which only
 * `clean` and `has_hooks` merge. The merge is pinned to the head that was
 * verified: a head that moved in between is skipped, not merged. Every path
 * to a merge (events, the comment sweep, the cron jobs) goes through here.
 * A refused merge is logged as an error and reported as `failed` with
 * GitHub's message; the caller decides whether that fails the run.
 *
 * When the base branch requires a merge queue (`tide.merge_queue: auto`),
 * the gate is the ticket: a pull request that passes is enqueued, pinned to
 * the verified head, and the queue does the rest; one that stops passing
 * while the bot's own entry waits is dequeued.
 *
 * @param octokit - a hydrated github client
 * @param context - the github context of the current action event
 * @param number - the pull request number
 * @param source - the resolved tide configuration, or its resolver for the pull request's base branch
 * @param lgtm - the resolved lgtm configuration; binding on by default
 * @param options - see EvaluateOptions
 */
export async function evaluateMerge(
  octokit: Octokit,
  context: Context,
  number: number,
  source: TideSource,
  lgtm: LgtmSettings = defaultLgtmSettings,
  options: EvaluateOptions = {},
): Promise<MergeVerdict> {
  if (options.once === true) {
    // `sweep` and `lgtm` both reach the same pull requests in a scheduled run
    const evaluatedThisRun = platform().state().tideEvaluated
    if (evaluatedThisRun.has(number)) {
      return skip(number, 'already evaluated in this run')
    }
    evaluatedThisRun.add(number)
  }

  const first = await getPull(octokit, context, number)
  const tide = typeof source === 'function' ? await source(first.base) : source

  let reason = blockedReason(first, tide)
  if (reason === undefined && lgtm.bind_to_commit && hasLgtmLabel(first.labels) && !(await isLgtmBound(octokit, context, first.sha))) {
    await stripStaleLgtm(octokit, context, number, first.sha)
    reason = `lgtm not bound to ${shortSha(first.sha)}`
  }
  if (reason !== undefined) {
    const dequeued = await dequeueIfOurs(octokit, context, number, tide, reason)
    return skip(number, dequeued ? `${reason} (dequeued)` : reason)
  }

  const queue = tide.merge_queue === 'auto' ? await queueState(octokit, context, number) : undefined
  if (queue?.enabled === true) {
    return evaluateInQueue(octokit, context, number, tide, first, queue)
  }

  const pr = await fetchMergeability(octokit, context, number, {
    retryIf: candidate => blockedReason(candidate, tide) === undefined,
    initial: first,
  })

  reason = blockedReason(pr, tide) ?? (mergeableStates.has(pr.state) ? undefined : `not mergeable (${pr.state})`)
  if (reason !== undefined) {
    return skip(number, reason)
  }
  if (pr.sha !== first.sha) {
    return skip(number, 'head moved during evaluation')
  }

  const outcome = await mergeOnce(octokit, context, number, tide, first.sha)
  if (outcome.result === 'merged') {
    platform().log.info(`merged pr #${number}`)
    return outcome
  }

  // two events for one pull request can race; the loser's merge is refused with 405 once the winner landed
  if (await isMerged(octokit, context, number)) {
    return skip(number, 'merged concurrently')
  }
  // 409: the head (or the base) moved between the verification and the merge; the next event re-evaluates
  if (outcome.status === 409) {
    return skip(number, /base branch/i.test(outcome.message) ? 'base branch moved' : 'head moved')
  }
  if (outcome.status === 403 && first.fork && await explainForkWorkflows(octokit, context, number, first)) {
    return skip(number, 'fork pull request with workflow changes: the token may not merge it')
  }

  platform().log.error(`could not merge pr #${number}: ${outcome.message}`)
  return outcome
}

const workflowsDir = '.github/workflows/'

/**
 * explainForkWorkflows diagnoses a 403 on a fork pull request: a GitHub App
 * token, `GITHUB_TOKEN` included, may not merge one when the merge involves
 * `.github/workflows/` changes, whether the base carries workflow files the
 * head lacks or the pull request changes some itself; that needs the
 * `workflows` permission, which `GITHUB_TOKEN` cannot be granted
 * (bors-ng/bors-ng#806, observed on cncf/automation#709). When that is the
 * case it tells the pull request so, once per head, and returns true.
 */
async function explainForkWorkflows(octokit: Octokit, context: Context, number: number, pr: Mergeability): Promise<boolean> {
  let behind: string[]
  let own: string[]
  try {
    const compared = await octokit.repos.compareCommitsWithBasehead({ ...context.repo, basehead: `${pr.sha}...${pr.base}` })
    behind = workflowFiles((compared.data.files ?? []).map(file => file.filename))
    const changed = await octokit.paginate(octokit.pulls.listFiles, { ...context.repo, pull_number: number, per_page: 100 })
    own = workflowFiles(changed.map(file => file.filename))
  }
  catch (e) {
    platform().log.debug(`could not diagnose the 403 on pr #${number}: ${e}`)
    return false
  }
  if (behind.length === 0 && own.length === 0) {
    return false
  }

  const what = [
    ...(behind.length > 0 ? [`(${fileList(behind)}) that the branch does not contain`] : []),
    ...(own.length > 0 ? [`(${fileList(own)}) that it changes`] : []),
  ].join(' and ')
  platform().log.warning(`pr #${number} is a fork pull request whose merge involves workflow files ${what}; the token may not merge it`)
  try {
    await createCommentOnce(octokit, context, number, `<!-- prow-github-actions/fork-workflows: ${shortSha(pr.sha)} -->`, [
      `GitHub does not let the workflow token merge this pull request: it comes from a fork and the merge involves workflow files ${what}.`,
      `Merging such a change needs the \`workflows\` permission, which \`GITHUB_TOKEN\` cannot have. Rebase onto \`${pr.base}\` (or merge it into this branch) so the branch carries the current workflows; a maintainer can also merge by hand or pass a token with the \`workflows\` scope as the \`token\` secret.`,
    ].join(' '))
  }
  catch (e) {
    platform().log.warning(`could not comment on pr #${number} about the workflow files: ${e}`)
  }
  return true
}

function workflowFiles(paths: string[]): string[] {
  return [...new Set(paths.filter(path => path.startsWith(workflowsDir)))].sort()
}

function fileList(paths: string[]): string {
  const shown = paths.slice(0, 5).map(path => `\`${path}\``).join(', ')
  return paths.length > 5 ? `${shown} and ${paths.length - 5} more` : shown
}

async function evaluateInQueue(
  octokit: Octokit,
  context: Context,
  number: number,
  tide: ResolvedTide,
  first: Mergeability,
  queue: NonNullable<Awaited<ReturnType<typeof queueState>>>,
): Promise<MergeVerdict> {
  if (queue.inQueue) {
    const entry = queue.entry
    return skip(number, entry === undefined ? 'in the merge queue' : `in the merge queue (position ${entry.position}, ${entry.state})`)
  }

  const pr = await fetchMergeability(octokit, context, number, {
    retryIf: candidate => blockedReason(candidate, tide) === undefined,
    initial: first,
  })
  const reason = blockedReason(pr, tide) ?? (queueRefusedStates.has(pr.state) ? `not mergeable (${pr.state})` : undefined)
  if (reason !== undefined) {
    return skip(number, reason)
  }
  if (pr.sha !== first.sha) {
    return skip(number, 'head moved during evaluation')
  }
  if (!mergeableStates.has(pr.state)) {
    platform().log.debug(`pr #${number}: mergeable_state is ${pr.state}; left to the merge queue`)
  }
  const warned = platform().state().warned
  if (!warned.has('merge-method-ignored') && (tide.merge_method !== 'merge' || platform().inputs.get('merge-method', { required: false }) !== '')) {
    warned.add('merge-method-ignored')
    platform().log.debug(`tide.merge_method ${tide.merge_method} is ignored on a merge queue branch: the queue's configured method wins`)
  }

  // the gate is the ticket; the queue does the rest
  const outcome = await enqueue(octokit, context, queue, first.sha)
  if (outcome.ok) {
    platform().log.info(`enqueued pr #${number}${outcome.position === undefined ? '' : ` (position ${outcome.position})`}`)
    return outcome.position === undefined ? { result: 'enqueued' } : { result: 'enqueued', position: outcome.position }
  }

  switch (outcome.kind) {
    case 'head_moved':
      return skip(number, 'head moved')
    case 'already_queued':
      return skip(number, 'already in the merge queue')
    case 'not_ready':
      return skip(number, `not ready for the merge queue: ${outcome.message}`)
    case 'forbidden': {
      const message = `cannot add pr #${number} to the merge queue: the token may not enqueue (grant contents: write and pull-requests: write, or pass a token that can — see automatic-merging.md#merge-queues): ${outcome.message}`
      platform().log.error(message)
      return { result: 'failed', message }
    }
    default:
      platform().log.error(`could not enqueue pr #${number}: ${outcome.message}`)
      return { result: 'failed', message: outcome.message }
  }
}

// a scheduled run would cost one GraphQL query per open pull request, so the cron and the sweep never dequeue
async function dequeueIfOurs(octokit: Octokit, context: Context, number: number, tide: ResolvedTide, reason: string): Promise<boolean> {
  if (tide.merge_queue !== 'auto' || context.eventName === 'schedule') {
    return false
  }
  const queue = await queueState(octokit, context, number)
  if (queue === undefined || !queue.inQueue) {
    return false
  }
  if (!enqueuedByBot(queue.entry, queue.entry?.enqueuer === undefined ? undefined : await tokenLogin(octokit))) {
    platform().log.debug(`pr #${number} was enqueued by ${queue.entry?.enqueuer ?? 'an unknown actor'}; leaving it in the queue`)
    return false
  }
  if (!(await dequeue(octokit, context, queue, number))) {
    return false
  }
  platform().log.info(`dequeued pr #${number}: ${reason}`)
  return true
}

/**
 * tryMergePullRequest is evaluateMerge without the reason or message.
 *
 * @param octokit - a hydrated github client
 * @param context - the github context of the current action event
 * @param number - the pull request number
 * @param tide - the resolved tide configuration, or its resolver for the pull request's base branch
 * @param lgtm - the resolved lgtm configuration; binding on by default
 * @param options - see EvaluateOptions
 */
export async function tryMergePullRequest(
  octokit: Octokit,
  context: Context,
  number: number,
  tide: TideSource,
  lgtm: LgtmSettings = defaultLgtmSettings,
  options: EvaluateOptions = {},
): Promise<MergeResult> {
  return (await evaluateMerge(octokit, context, number, tide, lgtm, options)).result
}

function skip(number: number, reason: string): MergeVerdict {
  platform().log.info(reason === 'merged concurrently' ? `pr #${number} was merged concurrently` : `skipping pr #${number}: ${reason}`)
  return { result: 'skipped', reason }
}

function blockedReason(pr: Mergeability, tide: ResolvedTide): string | undefined {
  if (pr.merged) {
    return 'already merged'
  }
  if (!pr.state_open) {
    return 'closed'
  }
  if (pr.locked) {
    return 'locked'
  }
  if (pr.draft) {
    return 'not mergeable (draft)'
  }
  const gate = meetsMergeGate(pr.labels, tide)
  return gate.ok ? undefined : gate.reason
}

function isUnknown(pr: Mergeability): boolean {
  return pr.state === 'unknown' || pr.mergeable === null
}

export async function getPull(octokit: Octokit, context: Context, number: number): Promise<Mergeability> {
  const { data } = await octokit.pulls.get({ ...context.repo, pull_number: number })
  return {
    state: data.mergeable_state,
    mergeable: data.mergeable ?? null,
    labels: data.labels.map(label => label.name),
    draft: data.draft ?? false,
    locked: data.locked,
    merged: data.merged,
    state_open: data.state === 'open',
    sha: data.head.sha,
    base: data.base.ref,
    fork: data.head.repo?.full_name !== undefined && data.head.repo.full_name !== data.base.repo?.full_name,
  }
}

async function isMerged(octokit: Octokit, context: Context, number: number): Promise<boolean> {
  try {
    return (await getPull(octokit, context, number)).merged
  }
  catch {
    return false
  }
}

/**
 * tideOnPullRequest is the `pull_request` / `pull_request_target` handler:
 * on `labeled`, `unlabeled`, `reopened`, `ready_for_review` and `edited` it
 * evaluates the pull request. `opened` (nothing can be mergeable yet) and
 * `synchronize` (a push removes `lgtm`) are skipped.
 *
 * @param context - the github context of the current action event
 */
export async function tideOnPullRequest(context: Context = platform().context()): Promise<void> {
  const action: string | undefined = context.payload.action
  if (action === undefined || !pullRequestActions.has(action)) {
    platform().log.debug(`tide: skipping ${action} action`)
    return
  }

  await evaluate(context, [pullNumber(context)])
}

/**
 * tideOnReview is the `pull_request_review` handler: a submitted or
 * dismissed review may satisfy or break branch protection and thereby flip
 * the pull request's mergeable_state. It does not turn reviews into `lgtm`.
 *
 * @param context - the github context of the current action event
 */
export async function tideOnReview(context: Context = platform().context()): Promise<void> {
  const action: string | undefined = context.payload.action
  if (action === undefined || !reviewActions.has(action)) {
    platform().log.debug(`tide: skipping ${action} review action`)
    return
  }

  await evaluate(context, [pullNumber(context)])
}

/**
 * tideOnComment runs after the comment commands: the bot's own label writes
 * fire no `labeled` event, so `/lgtm`, `/approve`, `/unhold`, `/remove-*` ...
 * must evaluate the pull request here. Issues and closed pull requests are
 * skipped without an API call.
 *
 * @param context - the github context of the current action event
 */
export async function tideOnComment(context: Context = platform().context()): Promise<void> {
  const issue = context.payload.issue
  if (issue === undefined) {
    throw new Error(`github context payload missing issue: ${JSON.stringify(context.payload)}`)
  }
  if (issue.pull_request === undefined) {
    platform().log.debug(`tide: #${issue.number} is not a pull request`)
    return
  }
  if (issue.state !== 'open') {
    platform().log.debug(`tide: pull request #${issue.number} is ${issue.state}`)
    return
  }

  await evaluate(context, [issue.number])
}

/**
 * tideOnCheckSuite is the `check_suite` and `status` handler: when checks
 * finish it evaluates every open pull request whose head is the commit,
 * from the payload's `pull_requests` or, when that is empty, by listing.
 *
 * @param context - the github context of the current action event
 */
export async function tideOnCheckSuite(context: Context = platform().context()): Promise<void> {
  const suite = context.payload.check_suite
  const conclusion: string | undefined = suite?.conclusion ?? context.payload.state
  if (conclusion !== undefined && hopelessConclusions.has(conclusion)) {
    platform().log.debug(`tide: a ${conclusion} ${context.eventName} cannot make a pull request mergeable`)
    return
  }

  const sha: unknown = suite?.head_sha ?? context.payload.sha
  if (typeof sha !== 'string') {
    throw new TypeError(`github context payload missing head sha: ${JSON.stringify(context.payload)}`)
  }

  const listed: number[] = (suite?.pull_requests ?? []).map((pr: { number: number }) => pr.number)
  await evaluate(context, listed, async octokit => pullRequestsForSha(octokit, context, sha))
}

/**
 * loadTide reads the configuration and resolves the tide section. The
 * `labels` default depends on whether the pull request's base branch has
 * OWNERS files (`[lgtm, approved]`) or not (`[lgtm]`), the same branch
 * `/approve` reads them from; without a base in scope the default branch
 * stands in. That lookup is skipped when `tide.labels` is configured, and
 * memoized per branch otherwise.
 *
 * @param octokit - a hydrated github client
 * @param context - the github context of the current action event
 * @param base - the pull request's base branch, when one is in scope
 */
export async function loadTide(octokit: Octokit, context: Context, base?: string): Promise<ResolvedTide> {
  const config = await loadProwConfig(octokit, context)
  let hasOwners = false
  if (config.tide.labels === undefined) {
    hasOwners = base === undefined ? await repoHasOwners(octokit, context) : await branchHasOwners(octokit, context, base)
  }
  return resolveTide(config.tide, platform().inputs.get('merge-method', { required: false }), { hasOwners, dcoConfigured: config.dco !== undefined })
}

async function evaluate(
  context: Context,
  numbers: number[],
  lookup?: (octokit: Octokit) => Promise<number[]>,
): Promise<void> {
  const octokit = newOctokitFromInputs()
  const config = await loadProwConfig(octokit, context)
  if (config.tide.merge_on_events === false) {
    platform().log.debug('tide: merge_on_events is false, leaving the merge to the lgtm cron')
    return
  }
  const tide: TideSource = base => loadTide(octokit, context, base)
  const lgtm = lgtmSettings(config)

  const candidates = numbers.length === 0 && lookup !== undefined ? await lookup(octokit) : numbers
  if (candidates.length === 0) {
    platform().log.debug('tide: no open pull request to evaluate')
    return
  }

  // settled, so one candidate whose evaluation throws neither stops nor hides the others
  const results = await Promise.allSettled(candidates.map(number => tryMergePullRequest(octokit, context, number, tide, lgtm)))
  const failed: string[] = []
  results.forEach((settled, i) => {
    if (settled.status === 'rejected') {
      platform().log.error(`could not evaluate pr #${candidates[i]}: ${settled.reason}`)
      failed.push(`#${candidates[i]} (could not evaluate: ${settled.reason})`)
    }
    else if (settled.value === 'failed') {
      failed.push(`#${candidates[i]}`)
    }
  })
  if (failed.length > 0) {
    throw new Error(`could not merge pull request(s) ${failed.join(', ')}`)
  }
}

function pullNumber(context: Context): number {
  const number: number | undefined = context.payload.pull_request?.number
  if (number === undefined) {
    throw new Error(`github context payload missing pull request: ${JSON.stringify(context.payload)}`)
  }
  return number
}
