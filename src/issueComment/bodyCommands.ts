import type { Context } from '../utils/context'

import { configuredCommands, dispatchCommands } from './handleIssueComment'

/**
 * bodyCommandContext builds the comment-shaped view of the body of a newly
 * opened issue or pull request: `comment.body` and `comment.user` carry the
 * body and its author, so the command handlers read them unchanged, and
 * `comment.id` is absent because the body is not a comment to react on.
 *
 * A `pull_request` payload carries no `issue`, so the pull request answers the
 * handlers' `issue.number`, `issue.user` and `issue.state` reads, with
 * `issue.pull_request` marking it as a pull request.
 *
 * @param context - the github context of the current action event
 */
export function bodyCommandContext(context: Context): Context | undefined {
  const payload = context.payload
  // a command is never replayed or smuggled in after the fact: only `opened` runs the body
  if (payload.action !== 'opened') {
    return undefined
  }

  const pull = payload.pull_request
  const subject = payload.issue ?? (pull === undefined ? undefined : { ...pull, pull_request: { url: pull.url } })
  if (subject === undefined) {
    return undefined
  }

  // the three fields of a Context: spreading the event object would drop a `repo` getter
  return {
    eventName: context.eventName,
    repo: context.repo,
    payload: {
      ...payload,
      issue: subject,
      comment: {
        body: subject.body ?? '',
        user: subject.user,
        html_url: subject.html_url,
      },
    },
  }
}

/**
 * handleBodyCommands treats the body of a newly opened issue or pull request
 * as a comment written by its author: the same parser, the same
 * `prow-commands` list and the same authorization, with the author as the
 * commenter, so a command the author may not use in a comment is refused the
 * same way here.
 * An empty `prow-commands` is not an error here, unlike on a comment: a
 * workflow that only runs `jobs` is a normal layout.
 *
 * @param context - the github context of the current action event
 */
export async function handleBodyCommands(context: Context): Promise<void> {
  const commandContext = bodyCommandContext(context)
  if (commandContext === undefined) {
    return
  }

  const commands = configuredCommands()
  if (commands.length === 0) {
    return
  }

  await dispatchCommands(commandContext, commands)
}
