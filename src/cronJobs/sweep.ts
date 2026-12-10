import type { Octokit, RestEndpointMethodTypes } from '@octokit/rest'
import type { BlunderbussSettings } from '../plugins/blunderbuss'
import type { ProwConfig, ResolvedTide } from '../utils/config'
import type { Context } from '../utils/context'

import { approvePendingRuns, okToTestLabel } from '../issueComment/trigger'
import { platform } from '../platform'
import { evaluateApproval } from '../plugins/approve'
import { blunderbussSettings, requestOwnersReviewers } from '../plugins/blunderbuss'
import { lgtmSettings } from '../plugins/lgtmBinding'
import { applyOwnersLabels } from '../plugins/ownersLabel'
import { enforceRequiredLabels } from '../plugins/requireMatchingLabel'
import { evaluateMerge, loadTide, successfulResults } from '../plugins/tide'
import { syncWipLabel } from '../plugins/wip'
import { loadProwConfig, resolveSweepLookback } from '../utils/config'
import { newOctokitFromInputs } from '../utils/octokit'
import { branchHasOwners } from '../utils/owners'

type PullsListItem = RestEndpointMethodTypes['pulls']['list']['response']['data'][number]

export interface SweepFailure {
  number: number
  message: string
}

export interface SweepResult {
  candidates: number[]
  merged: number[]
  /** handed to the base branch's merge queue */
  enqueued: number[]
  failures: SweepFailure[]
}

/** pull requests evaluated at once; keeps a busy repository within the api's secondary rate limits */
export const sweepConcurrency = 3

const pageSize = 100

/**
 * sweep is the scheduled job of the `pull_request` install mode: for every
 * open pull request updated within `sweep.lookback` it does what the
 * `pull_request` and `pull_request_review` handlers would have done with a
 * write token, in their order: the work-in-progress label (`wip`), the `require_matching_label` rules, the OWNERS
 * labels, blunderbuss on a fresh pull request nobody reviews yet, the
 * approval, the pending runs of a pull request labeled `ok-to-test`, then the merge path (lgtm binding, mergeability, merge). Each
 * pull request is evaluated sequentially, a few pull requests at a time; a
 * failure on one is collected and the rest still run. The run fails at the
 * end listing the failures.
 *
 * With `blunderbuss.delay` the window reaches back a further `delay`: a pull
 * request opened (or marked ready) inside the shifted window is due for
 * reviewers now, even when nothing has touched it since. Those older pull
 * requests get the blunderbuss step only.
 *
 * @param context - the github actions event context
 * @param now - the current time, injectable for tests
 */
export async function sweep(context: Context = platform().context(), now: Date = new Date()): Promise<SweepResult> {
  const octokit = newOctokitFromInputs()
  const config = await loadProwConfig(octokit, context)
  const lookbackMs = resolveSweepLookback(config.sweep)
  const since = new Date(now.getTime() - lookbackMs)
  const reviewers = blunderbussSettings(config)
  const due: DueWindow = { from: new Date(since.getTime() - reviewers.delay), to: new Date(now.getTime() - reviewers.delay) }

  const listed = await recentlyUpdatedPulls(octokit, context, due.from)
  const candidates = listed.filter(pr => new Date(pr.updated_at) >= since)
  const delayedOnly = listed.filter(pr => new Date(pr.updated_at) < since)
  platform().log.info(`sweep: ${candidates.length} candidate${candidates.length === 1 ? '' : 's'} updated since ${since.toISOString()}`)
  if (reviewers.delay > 0) {
    platform().log.info(`sweep: ${delayedOnly.length} more checked for delayed reviewers, updated since ${due.from.toISOString()}`)
  }

  const result: SweepResult = { candidates: candidates.map(pr => pr.number), merged: [], enqueued: [], failures: [] }
  const plugins = { lgtm: lgtmSettings(config), config, reviewers, since, due }

  await forEachLimited(delayedOnly, sweepConcurrency, async (pr) => {
    try {
      if (await branchHasOwners(octokit, context, pr.base.ref)) {
        await requestReviewersIfDue(octokit, context, pr, plugins)
      }
    }
    catch (e) {
      result.failures.push({ number: pr.number, message: `blunderbuss: ${e instanceof Error ? e.message : String(e)}` })
    }
  })

  await forEachLimited(candidates, sweepConcurrency, async (pr) => {
    const outcome = await sweepPullRequest(octokit, context, pr, plugins)
    if (outcome.result === 'merged') {
      result.merged.push(pr.number)
    }
    else if (outcome.result === 'enqueued') {
      result.enqueued.push(pr.number)
    }
    if (outcome.errors.length > 0) {
      result.failures.push({ number: pr.number, message: outcome.errors.join('; ') })
    }
  })

  if (result.failures.length > 0) {
    const list = result.failures.map(f => `#${f.number} (${f.message})`).join(', ')
    throw new Error(`sweep: ${result.failures.length} pull request(s) failed: ${list}`)
  }
  return result
}

/** pull requests that became ready for review inside this window are due for delayed reviewers */
interface DueWindow {
  from: Date
  to: Date
}

interface SweepPlugins {
  lgtm: ReturnType<typeof lgtmSettings>
  config: ProwConfig
  reviewers: BlunderbussSettings
  since: Date
  due: DueWindow
}

interface PullOutcome {
  result: 'merged' | 'enqueued' | 'evaluated'
  errors: string[]
}

type Step = [name: string, run: () => Promise<void>]

async function sweepPullRequest(octokit: Octokit, context: Context, pr: PullsListItem, plugins: SweepPlugins): Promise<PullOutcome> {
  const outcome: PullOutcome = { result: 'evaluated', errors: [] }
  // both memoized per base branch: one tree listing however many pull requests share it
  let hasOwners: boolean
  let tide: ResolvedTide
  try {
    hasOwners = await branchHasOwners(octokit, context, pr.base.ref)
    tide = await loadTide(octokit, context, pr.base.ref)
  }
  catch (e) {
    // collected like a failed step, so a base branch whose OWNERS or configuration cannot be read does not stop the other pull requests
    /* v8 ignore next -- branchHasOwners and loadTide rethrow every failure as an Error; the String(e) arm is unreachable */
    outcome.errors.push(`setup: ${e instanceof Error ? e.message : String(e)}`)
    platform().log.info(`sweep: #${pr.number} ${outcome.result} with ${outcome.errors.length} error(s)`)
    return outcome
  }
  const ownersSteps: Step[] = [
    ['owners-label', () => applyOwnersLabels(octokit, context, pr.number)],
    ['blunderbuss', () => plugins.reviewers.delay > 0
      ? requestReviewersIfDue(octokit, context, pr, plugins)
      : requestReviewersIfFresh(octokit, context, pr, plugins)],
    ['approve', () => evaluateApproval(octokit, context, pr.number)],
  ]
  const steps: Step[] = [
    ['wip', () => syncWipLabel(octokit, context, {
      issueNumber: pr.number,
      title: pr.title,
      isDraft: pr.draft === true,
      labels: (pr.labels ?? []).map(label => label.name),
    })],
    ['require-matching-label', () => enforceRequiredLabels(octokit, context, { issueNumber: pr.number, isPullRequest: true })],
    ...(hasOwners ? ownersSteps : []),
    ['ok-to-test', () => approveIfTrusted(octokit, context, pr)],
    ['tide', async () => {
      const verdict = await evaluateMerge(octokit, context, pr.number, tide, plugins.lgtm, { once: true })
      if (verdict.result === 'failed') {
        throw new Error(verdict.message)
      }
      if (successfulResults.has(verdict.result)) {
        outcome.result = verdict.result as 'merged' | 'enqueued'
      }
    }],
  ]

  for (const [name, step] of steps) {
    try {
      await step()
    }
    catch (e) {
      outcome.errors.push(`${name}: ${e instanceof Error ? e.message : String(e)}`)
    }
  }

  platform().log.info(`sweep: #${pr.number} ${outcome.result}${outcome.errors.length === 0 ? '' : ` with ${outcome.errors.length} error(s)`}`)
  return outcome
}

async function approveIfTrusted(octokit: Octokit, context: Context, pr: PullsListItem): Promise<void> {
  if (!(pr.labels ?? []).some(label => label.name.toLowerCase() === okToTestLabel)) {
    platform().log.debug(`sweep: #${pr.number} does not carry ${okToTestLabel}`)
    return
  }
  await approvePendingRuns(octokit, context, pr.number, pr.head.sha)
}

async function requestReviewersIfFresh(octokit: Octokit, context: Context, pr: PullsListItem, plugins: SweepPlugins): Promise<void> {
  if (new Date(pr.created_at) < plugins.since) {
    platform().log.debug(`sweep: #${pr.number} was opened before the window; no reviewers requested`)
    return
  }
  if (pr.draft === true || (pr.requested_reviewers ?? []).length > 0) {
    platform().log.debug(`sweep: #${pr.number} is a draft or already has requested reviewers`)
    return
  }
  const { data: reviews } = await octokit.pulls.listReviews({ ...context.repo, pull_number: pr.number, per_page: 1 })
  if (reviews.length > 0) {
    platform().log.debug(`sweep: #${pr.number} already has reviews`)
    return
  }

  await requestOwnersReviewers(octokit, context, pr.number, plugins.reviewers, { explicit: false, rng: Math.random })
}

/**
 * requestReviewersIfDue is blunderbuss with `delay`: a pull request whose
 * review clock (opened, or the last `ready_for_review` when drafts are
 * ignored) started inside the due window, and that still has no requested
 * reviewer or team and no review, gets reviewers now.
 */
async function requestReviewersIfDue(octokit: Octokit, context: Context, pr: PullsListItem, plugins: SweepPlugins): Promise<void> {
  const { reviewers: settings, due } = plugins
  if (settings.ignore_drafts && pr.draft === true) {
    platform().log.debug(`sweep: #${pr.number} is a draft`)
    return
  }
  if ((pr.requested_reviewers ?? []).length > 0 || (pr.requested_teams ?? []).length > 0) {
    platform().log.debug(`sweep: #${pr.number} already has requested reviewers`)
    return
  }

  let start = new Date(pr.created_at)
  if (start > due.to) {
    platform().log.debug(`sweep: #${pr.number} is not due for reviewers before ${new Date(start.getTime() + settings.delay).toISOString()}`)
    return
  }
  if (settings.ignore_drafts) {
    const ready = await lastReadyForReview(octokit, context, pr.number)
    if (ready !== undefined && ready > start) {
      start = ready
    }
  }
  if (start < due.from || start > due.to) {
    platform().log.debug(`sweep: #${pr.number} became ready at ${start.toISOString()}, outside the due window`)
    return
  }

  const { data: reviews } = await octokit.pulls.listReviews({ ...context.repo, pull_number: pr.number, per_page: 1 })
  if (reviews.length > 0) {
    platform().log.debug(`sweep: #${pr.number} already has reviews`)
    return
  }

  await requestOwnersReviewers(octokit, context, pr.number, settings, { explicit: false, rng: Math.random })
}

async function lastReadyForReview(octokit: Octokit, context: Context, pullNumber: number): Promise<Date | undefined> {
  let events: Array<{ event?: string, created_at?: string }>
  try {
    events = await octokit.paginate(octokit.issues.listEventsForTimeline, { ...context.repo, issue_number: pullNumber, per_page: 100 }) as Array<{ event?: string, created_at?: string }>
  }
  catch (e) {
    throw new Error(`could not read the timeline: ${e}`)
  }
  const times = events
    .filter(event => event.event === 'ready_for_review' && event.created_at !== undefined)
    .map(event => new Date(event.created_at!).getTime())
  return times.length === 0 ? undefined : new Date(Math.max(...times))
}

async function recentlyUpdatedPulls(octokit: Octokit, context: Context, since: Date): Promise<PullsListItem[]> {
  const candidates: PullsListItem[] = []

  for (let page = 1; ; page++) {
    let items: PullsListItem[]
    try {
      items = (await octokit.pulls.list({ ...context.repo, state: 'open', sort: 'updated', direction: 'desc', per_page: pageSize, page })).data
    }
    catch (e) {
      throw new Error(`sweep: could not list the open pull requests: ${e}`)
    }

    candidates.push(...items.filter(pr => new Date(pr.updated_at) >= since))
    const exhausted = items.length < pageSize || new Date(items[items.length - 1].updated_at) < since
    if (exhausted) {
      return candidates
    }
  }
}

/** runs fn over items, at most `limit` at once, in order */
export async function forEachLimited<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      await fn(items[next++])
    }
  })
  await Promise.all(workers)
}
