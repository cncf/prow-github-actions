import type { Octokit } from '@octokit/rest'
import type { Context } from './context'
import { platform } from '../platform'

interface BotComment {
  id: number
  body?: string | null
  user?: { login?: string, type?: string } | null
}

/**
 * createComment comments on the specified issue or pull request
 *
 * @param octokit - a hydrated github client
 * @param context - the github actions event context
 * @param issueNum - the issue associated with this runtime
 * @param message - the comment message body
 */
export async function createComment(
  octokit: Octokit,
  context: Context,
  issueNum: number,
  message: string,
): Promise<void> {
  try {
    await octokit.issues.createComment({
      ...context.repo,
      issue_number: issueNum,
      body: message,
    })
  }
  catch (e) {
    throw new Error(`could not add comment: ${e}`)
  }
}

/**
 * createCommentOnce posts `message` with `marker` (an invisible HTML comment)
 * appended, unless a bot comment carrying the marker already exists: one
 * explanation per fact, however many runs observe it.
 *
 * @param octokit - a hydrated github client
 * @param context - the github actions event context
 * @param issueNum - the issue or pull request
 * @param marker - what identifies this explanation, ex: `<!-- prow-github-actions/x: sha7 -->`
 * @param message - the comment message body
 * @returns whether a comment was posted
 */
export async function createCommentOnce(
  octokit: Octokit,
  context: Context,
  issueNum: number,
  marker: string,
  message: string,
): Promise<boolean> {
  const comments: BotComment[] = await octokit.paginate(octokit.issues.listComments, { ...context.repo, issue_number: issueNum, per_page: 100 })
  if ((await ownComments(octokit, comments, marker)).length > 0) {
    platform().log.debug(`#${issueNum} already carries ${marker}`)
    return false
  }
  await createComment(octokit, context, issueNum, `${message}\n\n${marker}`)
  return true
}

export function isBotUser(user: { login?: string, type?: string } | null | undefined): boolean {
  return user?.type === 'Bot' || user?.login === 'github-actions[bot]'
}

/**
 * ownComments keeps the comments that carry `marker` and were written by this
 * action: by a `Bot` user (`GITHUB_TOKEN`, a GitHub App), or by the user
 * behind the token when it is a user token (PAT), whose comments GitHub
 * attributes to an ordinary `User`. Without the second case, every run that
 * looks for its earlier comment misses it and posts another. The token's
 * login is read only when no `Bot` comment carries the marker, so a pull
 * request that already has one from `GITHUB_TOKEN` keeps using that one.
 *
 * @param octokit - a hydrated github client
 * @param comments - the comments of an issue or pull request
 * @param marker - the invisible HTML comment the action's comment carries
 */
export async function ownComments<T extends BotComment>(octokit: Octokit, comments: T[], marker: string): Promise<T[]> {
  const marked = comments.filter(comment => (comment.body ?? '').includes(marker))
  const byBots = marked.filter(comment => isBotUser(comment.user))
  // a Bot's comment answers without reading the token's login; so does no candidate at all
  if (byBots.length > 0 || marked.length === 0) {
    return byBots
  }
  const self = await tokenLogin(octokit)
  return self === undefined
    ? []
    : marked.filter(comment => comment.user?.login !== undefined && normalizeLogin(comment.user.login) === self)
}

const viewerQuery = 'query TokenLogin { viewer { login } }'

/**
 * tokenLogin is the login the token acts as, normalized by normalizeLogin,
 * read from the GraphQL `viewer`, which answers for every kind of token, an
 * installation token included where `GET /user` refuses (`github-actions` for
 * `GITHUB_TOKEN`, the App's slug for a GitHub App). It is read at most once
 * per event (RunState). Undefined when GitHub does not say, which callers
 * treat as "unknown": a failure here is a debug message, never a failed run.
 *
 * @param octokit - a hydrated github client
 */
export function tokenLogin(octokit: Octokit): Promise<string | undefined> {
  const cache = platform().state().tokenLogins
  const key = platform().apiBaseUrl()
  let pending = cache.get(key)
  if (pending === undefined) {
    pending = viewerLogin(octokit)
    cache.set(key, pending)
  }
  return pending
}

async function viewerLogin(octokit: Octokit): Promise<string | undefined> {
  try {
    const { viewer } = await octokit.graphql<{ viewer: { login: string } }>(viewerQuery)
    return normalizeLogin(viewer.login)
  }
  catch (e) {
    platform().log.debug(`could not read the token's login from the GraphQL viewer: ${e}`)
    return undefined
  }
}

/**
 * normalizeLogin lowercases a login and drops the `[bot]` suffix that REST
 * and webhook payloads give a `Bot` user and GraphQL leaves off, so that
 * `my-app[bot]` and `my-app` compare equal.
 *
 * @param login - a GitHub login
 */
export function normalizeLogin(login: string): string {
  return login.toLowerCase().replace(/\[bot\]$/, '')
}
