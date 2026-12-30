import * as core from '@actions/core'
import { http } from 'msw'
import { setupServer } from 'msw/node'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { handleIssueComment } from '../../src/issueComment/handleIssueComment'

import issueCommentEvent from '../fixtures/issues/issueCommentEvent.json'

import * as utils from '../testUtils'

const server = setupServer()
utils.failTestOnUnhandledRequests(server)
beforeAll(() => server.listen(utils.failOnUnhandledRequest))
afterEach(() => server.resetHandlers())
afterAll(() => server.close())

function pullComment(body: string, author = 'some-author', commenter = 'some-author') {
  const payload = structuredClone(issueCommentEvent)
  payload.comment.body = body
  payload.comment.user.login = commenter
  payload.issue.user.login = author
  Object.assign(payload.issue, {
    pull_request: { url: 'https://api.github.com/repos/Codertocat/Hello-World/pulls/1' },
  })
  return payload
}

describe('/draft and /ready', () => {
  beforeEach(() => {
    utils.setupActionsEnv('/draft /ready')
  })

  it('converts a pull request to draft', async () => {
    const payload = pullComment('/draft')
    server.use(
      http.get(`${utils.api}/repos/Codertocat/Hello-World/pulls/1`, utils.mockResponse(200, {
        node_id: 'PR_draft',
        draft: false,
      })),
      http.post(`${utils.api}/graphql`, utils.mockResponse(200, {
        data: { convertPullRequestToDraft: { pullRequest: { id: 'PR_draft', isDraft: true } } },
      })),
    )

    await handleIssueComment(new utils.MockContext(payload))
    expect(vi.mocked(core.setFailed)).not.toHaveBeenCalled()
  })

  it('marks a draft pull request ready for review', async () => {
    const payload = pullComment('/ready')
    server.use(
      http.get(`${utils.api}/repos/Codertocat/Hello-World/pulls/1`, utils.mockResponse(200, {
        node_id: 'PR_ready',
        draft: true,
      })),
      http.post(`${utils.api}/graphql`, utils.mockResponse(200, {
        data: { markPullRequestReadyForReview: { pullRequest: { id: 'PR_ready', isDraft: false } } },
      })),
    )

    await handleIssueComment(new utils.MockContext(payload))
    expect(vi.mocked(core.setFailed)).not.toHaveBeenCalled()
  })

  it('is a no-op when the pull request is already in the requested state', async () => {
    const payload = pullComment('/draft')
    server.use(
      http.get(`${utils.api}/repos/Codertocat/Hello-World/pulls/1`, utils.mockResponse(200, {
        node_id: 'PR_draft',
        draft: true,
      })),
    )

    await handleIssueComment(new utils.MockContext(payload))
    expect(vi.mocked(core.setFailed)).not.toHaveBeenCalled()
  })

  it('rejects an issue instead of changing an issue state', async () => {
    const payload = structuredClone(issueCommentEvent)
    payload.comment.body = '/draft'
    const setFailed = vi.spyOn(core, 'setFailed').mockImplementation(() => {})

    await handleIssueComment(new utils.MockContext(payload))
    expect(setFailed).toHaveBeenCalledWith(expect.stringContaining('/draft only applies to pull requests'))
  })

  it('allows collaborators who are not the author', async () => {
    const payload = pullComment('/ready', 'some-author', 'maintainer')
    const setFailed = vi.spyOn(core, 'setFailed').mockImplementation(() => {})
    server.use(
      http.get(`${utils.api}/repos/Codertocat/Hello-World/collaborators/maintainer`, utils.mockResponse(204)),
      http.get(`${utils.api}/repos/Codertocat/Hello-World/pulls/1`, utils.mockResponse(200, {
        node_id: 'PR_ready',
        draft: true,
      })),
      http.post(`${utils.api}/graphql`, utils.mockResponse(200, {
        data: { markPullRequestReadyForReview: { pullRequest: { id: 'PR_ready', isDraft: false } } },
      })),
    )

    await handleIssueComment(new utils.MockContext(payload))
    expect(setFailed).not.toHaveBeenCalled()
  })

  it('rejects unrelated users', async () => {
    const payload = pullComment('/draft', 'some-author', 'stranger')
    server.use(
      http.get(`${utils.api}/repos/Codertocat/Hello-World/collaborators/stranger`, utils.mockResponse(404)),
    )
    const setFailed = vi.spyOn(core, 'setFailed').mockImplementation(() => {})

    await handleIssueComment(new utils.MockContext(payload))
    expect(setFailed).toHaveBeenCalledWith(expect.stringContaining('not authorized to change the draft state'))
  })

  it('rejects arguments', async () => {
    const payload = pullComment('/ready now')
    const setFailed = vi.spyOn(core, 'setFailed').mockImplementation(() => {})

    await handleIssueComment(new utils.MockContext(payload))
    expect(setFailed).toHaveBeenCalledWith(expect.stringContaining('/ready does not accept arguments'))
  })

  it('rejects arguments on an earlier matching line', async () => {
    const payload = pullComment('/draft unexpected\n/draft')
    const setFailed = vi.spyOn(core, 'setFailed').mockImplementation(() => {})

    await handleIssueComment(new utils.MockContext(payload))
    expect(setFailed).toHaveBeenCalledWith(expect.stringContaining('/draft does not accept arguments'))
  })

  it('rejects draft and ready together without changing state', async () => {
    const payload = pullComment('/draft\n/ready')
    const setFailed = vi.spyOn(core, 'setFailed').mockImplementation(() => {})

    await handleIssueComment(new utils.MockContext(payload))
    expect(setFailed).toHaveBeenCalledWith(expect.stringContaining('/draft and /ready cannot be used together'))
  })
})
