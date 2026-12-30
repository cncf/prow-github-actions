import type { Context } from '../utils/context'

import { platform } from '../platform'
import { checkCollaborator } from '../utils/auth'
import { getCommandArgs, hasCommand } from '../utils/command'
import { newOctokitFromInputs } from '../utils/octokit'

const convertToDraftMutation = `
  mutation ConvertPullRequestToDraft($id: ID!) {
    convertPullRequestToDraft(input: {pullRequestId: $id}) {
      pullRequest { id isDraft }
    }
  }
`

const readyForReviewMutation = `
  mutation MarkPullRequestReadyForReview($id: ID!) {
    markPullRequestReadyForReview(input: {pullRequestId: $id}) {
      pullRequest { id isDraft }
    }
  }
`

async function setDraftState(context: Context, ready: boolean): Promise<void> {
  const octokit = newOctokitFromInputs()
  const issueNumber: number | undefined = context.payload.issue?.number
  const commentBody: string = context.payload.comment?.body ?? ''
  const commenterId: string | undefined = context.payload.comment?.user?.login

  if (issueNumber === undefined) {
    throw new Error('github context payload missing issue number')
  }
  if (context.payload.issue?.pull_request === undefined) {
    throw new Error(`/${ready ? 'ready' : 'draft'} only applies to pull requests`)
  }
  if (commenterId === undefined) {
    throw new Error('github context payload missing comment user')
  }

  const command = ready ? '/ready' : '/draft'
  if (hasCommand('/draft', commentBody) && hasCommand('/ready', commentBody)) {
    throw new Error('/draft and /ready cannot be used together')
  }
  if (getCommandArgs(command, commentBody).length > 0) {
    throw new Error(`/${ready ? 'ready' : 'draft'} does not accept arguments`)
  }

  const isAuthor = commenterId === context.payload.issue?.user?.login
  if (!isAuthor && !(await checkCollaborator(octokit, context, commenterId))) {
    throw new Error(`${commenterId} is not authorized to change the draft state of this pull request. Must be the author or a collaborator`)
  }

  try {
    const pull = await octokit.pulls.get({
      ...context.repo,
      pull_number: issueNumber,
    })
    const nodeId = pull.data.node_id
    const isDraft = pull.data.draft === true

    if (ready && !isDraft) {
      return
    }
    if (!ready && isDraft) {
      return
    }

    await octokit.graphql(ready ? readyForReviewMutation : convertToDraftMutation, {
      id: nodeId,
    })
  }
  catch (e) {
    throw new Error(`could not ${ready ? 'mark pull request ready for review' : 'convert pull request to draft'}: ${e}`)
  }
}

/** /draft converts a pull request to draft. */
export async function draft(context: Context = platform().context()): Promise<void> {
  await setDraftState(context, false)
}

/** /ready marks a draft pull request ready for review. */
export async function ready(context: Context = platform().context()): Promise<void> {
  await setDraftState(context, true)
}
