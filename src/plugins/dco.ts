import type { Octokit } from '@octokit/rest'
import type { ProwConfig } from '../utils/config'
import type { Context } from '../utils/context'

import { platform } from '../platform'
import { checkCollaborator } from '../utils/auth'
import { createComment, isBotUser, normalizeLogin } from '../utils/comments'
import { loadProwConfig } from '../utils/config'
import { getCurrentLabels, labelIssue, removeLabels } from '../utils/labeling'
import { newOctokitFromInputs } from '../utils/octokit'

/** the commit status the check maintains; Prow's dco plugin uses the same name */
export const dcoStatusContext = 'dco'
export const dcoYesLabel = 'dco-signoff: yes'
export const dcoNoLabel = 'dco-signoff: no'
/** marks the failure comment this handler owns, so it can be replaced and removed */
export const dcoCommentMarker = '<!-- prow-github-actions/dco -->'
// `GET /pulls/{n}/commits` answers at most 250 commits; at that size the list may be cut short
export const dcoCommitLimit = 250

const successDescription = 'All commits have Signed-off-by'
const failureDescription = 'Commits in PR missing Signed-off-by'
const truncatedDescription = `Too many commits: cannot check ${dcoCommitLimit} or more`
const permissionHint = 'grant `statuses: write` to the workflow so the dco status can be written'

// a `Signed-off-by: Name <email>` line anywhere in the message, like Prow's (?mi)^signed-off-by:
const signedOffPattern = /^signed-off-by:\s+\S.*<[^<>]+>\s*$/im

/** the `dco` section with every default applied */
export interface DcoSettings {
  skip_dco_check_for_members: boolean
  skip_dco_check_for_collaborators: boolean
  /** the organization whose members are trusted, the repository owner when unset or empty */
  trusted_org: string
  /** logins (or app slugs) whose commits are not checked */
  trusted_apps: string[]
  /** the file the failure comment links to */
  contributing_path: string
}

/**
 * dcoSettings applies the defaults to the `dco` section: every skip is off,
 * `trusted_org` is the repository's owner and `contributing_path` is
 * `CONTRIBUTING.md`.
 *
 * @param config - the merged prow configuration
 * @param owner - the repository owner
 */
export function dcoSettings(config: ProwConfig, owner: string): DcoSettings {
  const dco = config.dco ?? {}
  return {
    skip_dco_check_for_members: dco.skip_dco_check_for_members ?? false,
    skip_dco_check_for_collaborators: dco.skip_dco_check_for_collaborators ?? false,
    trusted_org: dco.trusted_org === undefined || dco.trusted_org === '' ? owner : dco.trusted_org,
    trusted_apps: dco.trusted_apps ?? [],
    contributing_path: dco.contributing_path ?? 'CONTRIBUTING.md',
  }
}

/**
 * isSignedOff reports whether a commit message carries a
 * `Signed-off-by: Name <email>` line, which is what the DCO needs.
 *
 * @param message - the full commit message
 */
export function isSignedOff(message: string): boolean {
  return signedOffPattern.test(message)
}

export function shortSha(sha: string): string {
  return sha.slice(0, 7)
}

/** one commit of the pull request, as far as the check needs it */
export interface CommitInfo {
  sha: string
  subject: string
  /** the GitHub login of the commit author, undefined for an unlinked author */
  login?: string
}

/** the fields of `GET /pulls/{n}/commits` the check reads */
interface ListedCommit {
  sha: string
  parents?: unknown[]
  author?: { login?: string, type?: string } | null
  commit: { message: string }
}

function toCommitInfo(commit: ListedCommit): CommitInfo {
  const subject = commit.commit.message.split('\n')[0]
  const login = commit.author?.login
  return login === undefined ? { sha: commit.sha, subject } : { sha: commit.sha, subject, login }
}

/**
 * contributingUrl is where the failure comment links: the file named by
 * `dco.contributing_path`, on the repository's default branch.
 *
 * @param context - the github context of the current action event
 * @param path - the configured path of the contributing guide
 */
export function contributingUrl(context: Context, path: string): string {
  const { owner, repo } = context.repo
  const branch = context.payload.repository?.default_branch ?? 'HEAD'
  return `https://github.com/${owner}/${repo}/blob/${branch}/${path}`
}

/**
 * checkDco reads the commits of one pull request and maintains the `dco`
 * commit status, the `dco-signoff: yes` / `dco-signoff: no` labels and the
 * one failure comment. Merge commits are skipped. When the `dco` section
 * is absent from the configuration the handler does nothing, which is what
 * makes the feature opt-in.
 *
 * @param octokit - a hydrated github client
 * @param context - the github actions event context
 * @param number - the pull request number
 * @param config - the merged prow configuration
 * @param sha - the head commit, read from the pull request when absent
 */
export async function checkDco(
  octokit: Octokit,
  context: Context,
  number: number,
  config: ProwConfig,
  sha?: string,
): Promise<void> {
  if (config.dco === undefined) {
    platform().log.debug(`dco: no dco section in the configuration; skipping #${number}`)
    return
  }

  const settings = dcoSettings(config, context.repo.owner)
  const head = sha ?? await headSha(octokit, context, number)

  const listed: ListedCommit[] = await listCommits(octokit, context, number)
  const truncated = listed.length >= dcoCommitLimit
  if (truncated) {
    platform().log.warning(`dco: #${number} carries ${dcoCommitLimit} or more commits; the sign-off cannot be checked`)
    await createStatus(octokit, context, head, 'error', truncatedDescription, contributingUrl(context, settings.contributing_path))
    return
  }

  const unsigned: CommitInfo[] = []
  for (const commit of listed) {
    if ((commit.parents ?? []).length > 1 || isSignedOff(commit.commit.message)) {
      continue
    }
    if (await isTrusted(octokit, context, commit.author?.login, settings)) {
      platform().log.debug(`dco: skipping ${shortSha(commit.sha)}, authored by a trusted user or app`)
      continue
    }
    unsigned.push(toCommitInfo(commit))
  }

  const signedOff = unsigned.length === 0
  const target = contributingUrl(context, settings.contributing_path)
  await createStatus(octokit, context, head, signedOff ? 'success' : 'failure', signedOff ? successDescription : failureDescription, target)
  await applyLabels(octokit, context, number, signedOff)

  await pruneFailureComments(octokit, context, number)
  if (signedOff) {
    return
  }

  await createComment(octokit, context, number, failureComment(unsigned, target))
  platform().log.info(`dco: #${number} has ${unsigned.length} commit(s) without a sign-off`)
}

async function headSha(octokit: Octokit, context: Context, number: number): Promise<string> {
  try {
    return (await octokit.pulls.get({ ...context.repo, pull_number: number })).data.head.sha
  }
  catch (e) {
    throw new Error(`dco: could not read pull request #${number}: ${e}`)
  }
}

async function listCommits(octokit: Octokit, context: Context, number: number): Promise<ListedCommit[]> {
  try {
    return (await octokit.pulls.listCommits({ ...context.repo, pull_number: number, per_page: dcoCommitLimit })).data
  }
  catch (e) {
    throw new Error(`dco: could not list the commits of #${number}: ${e}`)
  }
}

async function createStatus(
  octokit: Octokit,
  context: Context,
  sha: string,
  state: 'success' | 'failure' | 'error',
  description: string,
  targetUrl: string,
): Promise<void> {
  try {
    await octokit.repos.createCommitStatus({
      ...context.repo,
      sha,
      context: dcoStatusContext,
      state,
      description: description.slice(0, 140),
      target_url: targetUrl,
    })
  }
  catch (e) {
    const hint = isForbidden(e) ? `${permissionHint}: ` : ''
    throw new Error(`dco: could not set the ${dcoStatusContext} status of ${shortSha(sha)}: ${hint}${e}`)
  }
}

// a commit authored by a trusted user or app is not checked
async function isTrusted(octokit: Octokit, context: Context, login: string | undefined, settings: DcoSettings): Promise<boolean> {
  if (login === undefined) {
    return false
  }
  if (settings.trusted_apps.some(app => normalizeLogin(app) === normalizeLogin(login))) {
    return true
  }
  if (settings.skip_dco_check_for_members && await isOrgMember(octokit, settings.trusted_org, login)) {
    return true
  }
  return settings.skip_dco_check_for_collaborators && await checkCollaborator(octokit, context, login)
}

async function isOrgMember(octokit: Octokit, org: string, login: string): Promise<boolean> {
  try {
    await octokit.orgs.checkMembershipForUser({ org, username: login })
    return true
  }
  catch (e) {
    // a 404 is a plain "not a member"; any other failure leaves the commit checked, which is the safe side
    platform().log.debug(`dco: could not read the ${org} membership of ${login}: ${e}`)
    return false
  }
}

async function applyLabels(octokit: Octokit, context: Context, number: number, signedOff: boolean): Promise<void> {
  let current: string[]
  try {
    current = await getCurrentLabels(octokit, context, number)
  }
  catch (e) {
    throw new Error(`dco: could not read the labels of #${number}: ${e}`)
  }

  const present = new Set(current.map(label => label.toLowerCase()))
  const wanted = signedOff ? dcoYesLabel : dcoNoLabel
  const unwanted = signedOff ? dcoNoLabel : dcoYesLabel

  if (present.has(unwanted.toLowerCase())) {
    await removeLabels(octokit, context, number, [unwanted])
  }
  if (!present.has(wanted.toLowerCase())) {
    await labelIssue(octokit, context, number, [wanted])
  }
}

// one failure comment per pull request: the old one goes before the new one, and none survives a passing check
async function pruneFailureComments(octokit: Octokit, context: Context, number: number): Promise<void> {
  let comments: Array<{ id: number, body?: string | null, user?: { login?: string, type?: string } | null }>
  try {
    comments = await octokit.paginate(octokit.issues.listComments, { ...context.repo, issue_number: number, per_page: 100 })
  }
  catch (e) {
    throw new Error(`dco: could not read the comments of #${number}: ${e}`)
  }

  for (const comment of comments) {
    if (!isBotUser(comment.user) || !(comment.body ?? '').includes(dcoCommentMarker)) {
      continue
    }
    try {
      await octokit.issues.deleteComment({ ...context.repo, comment_id: comment.id })
    }
    catch (e) {
      throw new Error(`dco: could not remove the failure comment of #${number}: ${e}`)
    }
  }
}

function failureComment(unsigned: CommitInfo[], target: string): string {
  const commits = unsigned
    .map(commit => `- \`${shortSha(commit.sha)}\` ${commit.subject}${commit.login === undefined ? '' : ` (by ${commit.login})`}`)
    .join('\n')

  return [
    `Thanks for your pull request. Before we can look at it, you'll need to add a DCO sign-off to your commits.`,
    `Follow the instructions in the [contributing guide](${target}) to update your commits with the DCO. Full details of the Developer Certificate of Origin are at [developercertificate.org](https://developercertificate.org/).`,
    `The list of commits missing the sign-off:\n\n${commits}`,
    `Fix them with \`git commit --amend -s\` for the last commit, or \`git rebase --signoff <your base branch>\` for earlier ones, then push with \`--force-with-lease\`.`,
    dcoCommentMarker,
  ].join('\n\n')
}

function isForbidden(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'status' in error && error.status === 403
}

export const dcoActions = new Set(['opened', 'reopened', 'synchronize'])

/**
 * dcoOnPullRequest is the `pull_request` / `pull_request_target` handler: on
 * `opened`, `reopened` and `synchronize` it checks the commits of the pull
 * request. It runs only when the `dco` section is configured.
 *
 * @param context - the github context of the current action event
 */
export async function dcoOnPullRequest(context: Context = platform().context()): Promise<void> {
  const action: string | undefined = context.payload.action
  if (action === undefined || !dcoActions.has(action)) {
    platform().log.debug(`dco: skipping the ${action} action`)
    return
  }

  const number: number | undefined = context.payload.pull_request?.number
  if (number === undefined) {
    throw new Error(`github context payload missing pull request: ${JSON.stringify(context.payload)}`)
  }

  const octokit = newOctokitFromInputs()
  const config = await loadProwConfig(octokit, context)
  if (config.dco === undefined) {
    platform().log.debug('dco: no dco section in the configuration; the check is off')
    return
  }

  await checkDco(octokit, context, number, config, context.payload.pull_request?.head?.sha)
  platform().log.info(`dco: checked #${number}`)
}

/**
 * checkDcoOnComment is the `/check-dco` command: it re-runs the check on a
 * pull request. Anyone may use it, since it only re-reads the commits; on an
 * issue it does nothing.
 *
 * @param context - the github context of the current action event
 */
export async function checkDcoOnComment(context: Context = platform().context()): Promise<void> {
  const issue = context.payload.issue
  if (issue === undefined) {
    throw new Error(`github context payload missing issue: ${JSON.stringify(context.payload)}`)
  }
  if (issue.pull_request === undefined) {
    platform().log.debug(`dco: #${issue.number} is not a pull request`)
    return
  }

  const octokit = newOctokitFromInputs()
  const config = await loadProwConfig(octokit, context)
  if (config.dco === undefined) {
    platform().log.debug('dco: no dco section in the configuration; the check is off')
    return
  }

  await checkDco(octokit, context, issue.number, config)
  platform().log.info(`dco: re-checked #${issue.number}`)
}
