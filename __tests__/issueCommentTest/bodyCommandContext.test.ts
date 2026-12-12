import { describe, expect, it } from 'vitest'

import { bodyCommandContext } from '../../src/issueComment/bodyCommands'
import issuePayload from '../fixtures/issues/issue.json'
import prOpenedEvent from '../fixtures/pullReq/pullReqOpenedEvent.json'
import * as utils from '../testUtils'

function issueOpenedEvent() {
  return { action: 'opened', issue: structuredClone(issuePayload), repository: prOpenedEvent.repository }
}

describe('bodyCommandContext', () => {
  it('reads the body and the author of a newly opened issue as the comment', () => {
    const payload = issueOpenedEvent()
    payload.issue.body = '/kind feature'
    const context = new utils.MockContext(payload)

    const view = bodyCommandContext(context)!

    expect(view.payload.comment?.body).toBe('/kind feature')
    expect(view.payload.comment?.user?.login).toBe('octocat')
    expect(view.payload.comment?.html_url).toBe(payload.issue.html_url)
    expect(view.payload.issue).toEqual(payload.issue)
    expect(view.payload.comment?.id).toBeUndefined()
    expect(view.repo).toEqual(context.repo)
  })

  it('answers the issue reads of a pull_request payload from the pull request', () => {
    const payload = structuredClone(prOpenedEvent) as typeof prOpenedEvent
    payload.pull_request.body = '/hold'
    const context = new utils.MockContext(payload)
    expect(context.payload.issue).toBeUndefined()

    const view = bodyCommandContext(context)!

    expect(view.payload.comment?.body).toBe('/hold')
    expect(view.payload.comment?.user?.login).toBe(payload.pull_request.user.login)
    expect(view.payload.issue?.number).toBe(payload.pull_request.number)
    expect(view.payload.issue?.state).toBe('open')
    expect(view.payload.issue?.user?.login).toBe(payload.pull_request.user.login)
    // a pull request, not an issue: the handlers take the pull request paths
    expect(view.payload.issue?.pull_request).toEqual({ url: payload.pull_request.url })
    expect(view.payload.pull_request).toEqual(payload.pull_request)
  })

  it('reads a body that arrives as null as an empty comment', () => {
    const payload = issueOpenedEvent() as { action: string, issue: { body: string | null } }
    payload.issue.body = null
    const context = new utils.MockContext(payload as never)

    expect(bodyCommandContext(context)?.payload.comment?.body).toBe('')
  })

  it.each(['edited', 'reopened', 'closed', 'labeled'])('runs no body on a %s action', (action) => {
    const payload = issueOpenedEvent()
    payload.issue.body = '/kind feature'
    payload.action = action

    expect(bodyCommandContext(new utils.MockContext(payload))).toBeUndefined()
  })

  it('is undefined for an opened event that carries neither an issue nor a pull request', () => {
    const context = new utils.MockContext({ action: 'opened', repository: prOpenedEvent.repository })

    expect(bodyCommandContext(context)).toBeUndefined()
  })
})
