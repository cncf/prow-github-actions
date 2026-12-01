import { http } from 'msw'
import { setupServer } from 'msw/node'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { cc } from '../../src/issueComment/cc'
import { lock } from '../../src/issueComment/lock'
import { milestone } from '../../src/issueComment/milestone'
import { retitle } from '../../src/issueComment/retitle'

import issueCommentEvent from '../fixtures/issues/issueCommentEvent.json'
import * as utils from '../testUtils'

// The optional chains on `comment?.user?.login` and `comment?.body` of /cc, /lock,
// /milestone and /retitle: a comment whose `user` is null (a deleted account) or a
// payload with no comment reaches each handler's own refusal or reply, not a
// TypeError reading the login or the body.

const server = setupServer()
utils.failTestOnUnhandledRequests(server)
beforeAll(() => server.listen(utils.failOnUnhandledRequest))
beforeEach(() => utils.setupActionsEnv('/cc /lock /milestone /retitle'))
afterEach(() => server.resetHandlers())
afterAll(() => server.close())

const repo = `${utils.api}/repos/Codertocat/Hello-World`
// octokit drops the undefined login from the collaborator probe's path, as triggerGuards.test.ts pins for /retest
const collaboratorProbe = `${repo}/collaborators`

function commentWithoutUser(body: string) {
  const payload = structuredClone(issueCommentEvent) as Record<string, unknown>
  payload.comment = { ...issueCommentEvent.comment, body, user: null }
  return new utils.MockContext(payload)
}

function withoutComment() {
  const { comment: _comment, ...payload } = structuredClone(issueCommentEvent)
  return new utils.MockContext(payload)
}

describe('/cc with no commenter', () => {
  it.each([
    ['a comment whose user is null', () => commentWithoutUser('/cc')],
    ['no comment at all', withoutComment],
  ])('on an issue replies that it applies to pull requests, with %s', async (_name, contextFor) => {
    const observeReq = new utils.ObserveRequest()
    server.use(http.post(`${repo}/issues/1/comments`, utils.mockResponse(200, null, observeReq)))

    await expect(cc(contextFor())).resolves.toBeUndefined()

    await expect(observeReq.called()).resolves.toBe('called')
    expect(await observeReq.body()).toEqual({ body: '`/cc` only applies to pull requests.' })
  })
})

describe('/lock with no commenter', () => {
  it('refuses a comment whose user is null as not a collaborator, without locking', async () => {
    const observeProbe = new utils.ObserveRequest()
    const observeLock = new utils.ObserveRequest()
    server.use(
      http.get(collaboratorProbe, utils.mockResponse(404, { message: 'Not Found' }, observeProbe)),
      http.put(`${repo}/issues/1/lock`, utils.mockResponse(200, null, observeLock)),
    )

    await expect(lock(commentWithoutUser('/lock'))).rejects.toThrow('commenter is not a collaborator user')

    await expect(observeProbe.called()).resolves.toBe('called')
    await expect(observeLock.notCalled()).resolves.toBe('not called')
  })
})

describe('/milestone with no commenter', () => {
  it.each([
    ['a comment whose user is null', () => commentWithoutUser('/milestone v1.0')],
    ['no comment at all', withoutComment],
  ])('refuses %s as not a collaborator, before reading the milestone', async (_name, contextFor) => {
    const observeProbe = new utils.ObserveRequest()
    const observeList = new utils.ObserveRequest()
    const observeUpdate = new utils.ObserveRequest()
    server.use(
      http.get(collaboratorProbe, utils.mockResponse(404, { message: 'Not Found' }, observeProbe)),
      http.get(`${repo}/milestones`, utils.mockResponse(200, [], observeList)),
      http.patch(`${repo}/issues/1`, utils.mockResponse(200, null, observeUpdate)),
    )

    await expect(milestone(contextFor())).rejects.toThrow(
      'commenter is not authorized to set a milestone. Must be repo collaborator',
    )

    await expect(observeProbe.called()).resolves.toBe('called')
    await expect(observeList.notCalled()).resolves.toBe('not called')
    await expect(observeUpdate.notCalled()).resolves.toBe('not called')
  })
})

describe('/retitle with no commenter', () => {
  it('refuses a comment whose user is null as not a collaborator, without retitling', async () => {
    const observeProbe = new utils.ObserveRequest()
    const observeUpdate = new utils.ObserveRequest()
    server.use(
      http.get(collaboratorProbe, utils.mockResponse(404, { message: 'Not Found' }, observeProbe)),
      http.patch(`${repo}/issues/1`, utils.mockResponse(200, null, observeUpdate)),
    )

    await expect(retitle(commentWithoutUser('/retitle A new title'))).rejects.toThrow(
      'undefined is not authorized to retitle this issue. Must be repo collaborator',
    )

    await expect(observeProbe.called()).resolves.toBe('called')
    await expect(observeUpdate.notCalled()).resolves.toBe('not called')
  })
})
