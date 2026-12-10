import type { Octokit } from '@octokit/rest'
import type { WipConfig } from '../utils/config'
import type { Context } from '../utils/context'
import type { Verdict } from './requireMatchingLabel'

import { platform } from '../platform'
import { compilePattern, defaultWipTitleRegexp, loadProwConfig, resolveWipLabel } from '../utils/config'
import { labelIssue, removeLabels } from '../utils/labeling'
import { newOctokitFromInputs } from '../utils/octokit'

/** a pull request to sync the work-in-progress label on */
export interface WipSubject {
  issueNumber: number
  title: string
  isDraft: boolean
  /** the names of the labels it carries */
  labels: string[]
}

const triggerActions = new Set(['opened', 'reopened', 'edited', 'ready_for_review', 'converted_to_draft'])

/**
 * isWorkInProgress decides, like Prow's wip plugin, whether a pull request
 * is a work in progress: its title matches `title_regexp` (default Prow's
 * `(?i)^\W?WIP\W`), or it is a draft and `drafts` is on (the default).
 *
 * @param target - the pull request
 * @param wip - the merged wip section
 */
export function isWorkInProgress(target: WipSubject, wip: WipConfig): boolean {
  return ((wip.drafts ?? true) && target.isDraft) || compilePattern(wip.title_regexp ?? defaultWipTitleRegexp).test(target.title)
}

/**
 * wipVerdict says what keeps the label in sync with the pull request:
 * nothing when it already is.
 *
 * @param target - the pull request
 * @param wip - the merged wip section
 */
export function wipVerdict(target: WipSubject, wip: WipConfig): Verdict {
  const label = resolveWipLabel(wip)
  const hasLabel = target.labels.includes(label)
  const inProgress = isWorkInProgress(target, wip)
  if (inProgress && !hasLabel) {
    return 'add'
  }
  if (!inProgress && hasLabel) {
    return 'remove'
  }
  return 'none'
}

/**
 * wip is the `pull_request` / `pull_request_target` handler modelled on
 * Prow's wip plugin: on `opened`, `reopened`, `edited`, `ready_for_review`
 * and `converted_to_draft` it adds `wip.label` (default
 * `do-not-merge/work-in-progress`) to a draft or a pull request whose title
 * matches `wip.title_regexp`, and removes it from one that is neither. tide runs
 * after it in the same event, so a pull request the removal unblocks is
 * evaluated for merge right away: the token's own label write raises no
 * event.
 *
 * @param context - the github context of the current action event
 */
export async function wip(context: Context = platform().context()): Promise<void> {
  const action: string | undefined = context.payload.action
  if (action === undefined || !triggerActions.has(action)) {
    platform().log.debug(`wip: skipping ${action} action`)
    return
  }

  const pr = context.payload.pull_request
  if (pr === undefined) {
    throw new Error(`github context payload missing pull request: ${JSON.stringify(context.payload)}`)
  }

  const octokit = newOctokitFromInputs()
  await syncWipLabel(octokit, context, {
    issueNumber: pr.number,
    title: pr.title,
    isDraft: pr.draft === true,
    labels: pr.labels.map((label: { name: string }) => label.name),
  })
}

/**
 * syncWipLabel adds or removes the work-in-progress label so that it
 * matches the pull request; it makes no request when the label is already
 * right.
 *
 * @param octokit - a hydrated github client
 * @param context - the github context of the current action event
 * @param target - the pull request
 */
export async function syncWipLabel(octokit: Octokit, context: Context, target: WipSubject): Promise<void> {
  const config = await loadProwConfig(octokit, context)
  const label = resolveWipLabel(config.wip)
  const verdict = wipVerdict(target, config.wip)
  switch (verdict) {
    case 'add':
      platform().log.info(`wip: #${target.issueNumber} is a work in progress, adding ${label}`)
      await labelIssue(octokit, context, target.issueNumber, [label])
      break

    case 'remove':
      platform().log.info(`wip: #${target.issueNumber} is no longer a work in progress, removing ${label}`)
      await removeLabels(octokit, context, target.issueNumber, [label])
      break

    default:
      platform().log.debug(`wip: ${label} is already correct on #${target.issueNumber}`)
  }
}
