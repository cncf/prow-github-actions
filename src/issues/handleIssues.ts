import type { Context } from '../utils/context'
import type { EventHandler } from '../utils/events'

import { handleBodyCommands } from '../issueComment/bodyCommands'
import { platform } from '../platform'
import { requireMatchingLabel } from '../plugins/requireMatchingLabel'
import { runEventHandlers } from '../utils/events'

/** handlers that run on every `issues` event */
export const issueEventHandlers: EventHandler[] = [requireMatchingLabel]

/**
 * Dispatches an `issues` event to the registered handlers.
 * The body of a newly opened issue runs its commands as a comment by its
 * author first, so a `/kind feature` in the body is applied before the
 * `require_matching_label` rules look for it. A pull request also arrives as an
 * `issues` event; its body is read once, by the `pull_request` handler.
 *
 * @param context - the github context of the current action event
 */
export async function handleIssues(context: Context = platform().context()): Promise<void> {
  if (context.payload.issue?.pull_request === undefined) {
    await handleBodyCommands(context)
  }

  await runEventHandlers('issues', issueEventHandlers, context)
}
