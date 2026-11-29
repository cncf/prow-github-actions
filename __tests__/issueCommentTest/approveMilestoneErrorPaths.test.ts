import * as core from '@actions/core'
import { http } from 'msw'
import { setupServer } from 'msw/node'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { approve } from '../../src/issueComment/approve'
import { milestone } from '../../src/issueComment/milestone'
import * as auth from '../../src/utils/auth'

import issueCommentEvent from '../fixtures/issues/issueCommentEvent.json'
import pullReqListReviews from '../fixtures/pullReq/pullReqListReviews.json'
import * as utils from '../testUtils'
import { prHandlers } from '../utils/ownersFixtures'

// the auth helpers are stubbed so each error path can be reached
// without routing the membership, collaborator and comment probes
vi.mock('../../src/utils/auth', { spy: true })

// the viewer query (the token's own login, read on cancel) answers github-actions[bot]
const server = setupServer(utils.noMergeQueue)
utils.failTestOnUnhandledRequests(server)
beforeAll(() =>
  server.listen(utils.failOnUnhandledRequest),
)
afterEach(() => server.resetHandlers())
afterAll(() => server.close())

const issue = `${utils.api}/repos/Codertocat/Hello-World/issues/1`
const pull = `${utils.api}/repos/Codertocat/Hello-World/pulls/1`
const forbidden = { message: 'Resource not accessible by integration' }

// a pull request whose base branch has no OWNERS files, so /approve takes the legacy review path
function comment(body: string) {
  const payload = structuredClone(issueCommentEvent)
  payload.comment.body = body
  return new utils.MockContext({ ...payload, issue: { ...payload.issue, pull_request: { url: pull } } })
}

function commentWithoutIssue(body: string) {
  const context = comment(body)
  delete context.payload.issue
  return context
}

function failing(method: 'get' | 'post' | 'put', url: string) {
  server.use(http[method](url, utils.mockResponse(403, forbidden)))
}

beforeEach(() => {
  utils.setupActionsEnv()
  server.use(...prHandlers({}, ['x.go']))
})

describe('/approve error paths', () => {
  it('throws when the payload has no issue number', async () => {
    await expect(approve(commentWithoutIssue('/approve'))).rejects.toThrow(
      /missing issue number/,
    )
  })

  it('a payload with neither issue nor comment still fails with the missing-issue-number error, not a TypeError', async () => {
    const context = commentWithoutIssue('/approve')
    delete context.payload.comment

    await expect(approve(context)).rejects.toThrow(/github context payload missing issue number/)
  })

  it('wraps a failed review creation', async () => {
    vi.mocked(auth.assertAuthorizedByOwnersOrMembership).mockResolvedValueOnce()
    failing('post', `${pull}/reviews`)

    await expect(approve(comment('/approve'))).rejects.toThrow(/could not create review/)
  })

  it('logs the refusal at error level before replying with it', async () => {
    vi.mocked(auth.assertAuthorizedByOwnersOrMembership).mockRejectedValueOnce(new Error('not an approver'))
    server.use(http.post(`${issue}/comments`, utils.mockResponse(201, {})))
    const error = vi.spyOn(core, 'error').mockImplementation(() => {})

    await expect(approve(comment('/approve'))).rejects.toThrow('not an approver')
    expect(error).toHaveBeenCalledWith('Cannot approve the pull request: Error: not an approver')
  })

  it('still fails with the auth error when the refusal comment cannot be posted', async () => {
    const cause = new Error('not an approver')
    vi.mocked(auth.assertAuthorizedByOwnersOrMembership).mockRejectedValueOnce(cause)
    failing('post', `${issue}/comments`)
    const error = vi.spyOn(core, 'error').mockImplementation(() => {})

    await expect(approve(comment('/approve'))).rejects.toBe(cause)
    expect(error).toHaveBeenCalledWith(
      expect.stringContaining('Could not comment with an auth error'),
    )
  })

  it('wraps a failed review listing on cancel', async () => {
    vi.mocked(auth.assertAuthorizedByOwnersOrMembership).mockResolvedValueOnce()
    failing('get', `${pull}/reviews`)

    await expect(approve(comment('/approve cancel'))).rejects.toThrow(
      /could not remove latest review: Error: could not list reviews for PR 1/,
    )
  })

  it('wraps a failed review dismissal on cancel', async () => {
    vi.mocked(auth.assertAuthorizedByOwnersOrMembership).mockResolvedValueOnce()
    server.use(http.get(`${pull}/reviews`, utils.mockResponse(200, pullReqListReviews)))
    failing('put', `${pull}/reviews/80/dismissals`)

    await expect(approve(comment('/remove-approve'))).rejects.toThrow(
      /could not remove latest review: Error: could not dismiss review/,
    )
  })
})

describe('/milestone error paths', () => {
  it('throws when the payload has no issue number', async () => {
    await expect(milestone(commentWithoutIssue('/milestone v1'))).rejects.toThrow(
      /missing issue number/,
    )
  })
})
