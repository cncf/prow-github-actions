import type { Context } from '../utils/context'
import type { EventHandler } from '../utils/events'

import { bodyCommands } from '../issueComment/handleIssueComment'
import { platform } from '../platform'
import { requireMatchingLabel } from '../plugins/requireMatchingLabel'

import { runEventHandlers } from '../utils/events'

/** runs `/commands` found in the issue body when an issue is opened */
export async function bodyCommandsOnIssue(context: Context): Promise<void | 'stop'> {
  return await bodyCommands(context, platform().inputs.get('prow-commands', { required: false }))
}

/** handlers that run on every `issues` event */
export const issueEventHandlers: EventHandler[] = [bodyCommandsOnIssue, requireMatchingLabel]

/**
 * Dispatches an `issues` event to the registered handlers.
 *
 * @param context - the github context of the current action event
 */
export async function handleIssues(context: Context = platform().context()): Promise<void> {
  await runEventHandlers('issues', issueEventHandlers, context)
}
