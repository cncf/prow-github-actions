import * as core from '@actions/core'
import { http } from 'msw'
import { setupServer } from 'msw/node'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { handlePullReq } from '../../src/pullReq/handlePullReq'
import issuePayload from '../fixtures/issues/issue.json'

import pullReqOpenedEvent from '../fixtures/pullReq/pullReqOpenedEvent.json'
import * as utils from '../testUtils'
import { prHandlers } from '../utils/ownersFixtures'

// removal is tied to new commits, so the cases below run on `synchronize`
const pullReqEvent = { ...pullReqOpenedEvent, action: 'synchronize' }

const server = setupServer(utils.noMergeQueue, ...utils.noOrgOrRepoConfigExcept())
utils.failTestOnUnhandledRequests(server)
beforeAll(() =>
  server.listen(utils.failOnUnhandledRequest),
)
afterEach(() => server.resetHandlers())
afterAll(() => server.close())

describe('onPrLgtm', () => {
  beforeEach(() => {
    utils.setupJobsEnv('lgtm')
  })

  it('removes the label lgtm', async () => {
    const prContext = new utils.MockContext(pullReqEvent)

    const payload = structuredClone(issuePayload)
    payload.labels.push({
      id: 1999,
      node_id: 'MEOW111=',
      url: 'https://api.github.com/repos/octocat/Hello-World/labels/lgtm',
      name: 'lgtm',
      description: 'looks good to me',
      color: 'f29513',
      default: false,
    })

    // owners-label and approve run on synchronize too and find no OWNERS files here
    const observeReq = new utils.ObserveRequest()
    server.use(
      ...prHandlers({}, ['src/file1.txt']),
      utils.defaultBranchTree(),
      http.get(
        `${utils.api}/repos/Codertocat/Hello-World/issues/1`,
        utils.mockResponse(200, payload),
      ),
      http.delete(
        `${utils.api}/repos/Codertocat/Hello-World/issues/1/labels/lgtm`,
        utils.mockResponse(200, null, observeReq),
      ),
    )

    await expect(handlePullReq(prContext)).resolves.not.toThrow()
    await expect(observeReq.called()).resolves.toBe('called')
  })

  it('logs the labels it read before deciding', async () => {
    const prContext = new utils.MockContext(pullReqEvent)
    const debug = vi.spyOn(core, 'debug')

    server.use(
      ...prHandlers({}, ['src/file1.txt']),
      utils.defaultBranchTree(),
      http.get(
        `${utils.api}/repos/Codertocat/Hello-World/issues/1`,
        utils.mockResponse(200, issuePayload),
      ),
    )

    await expect(handlePullReq(prContext)).resolves.not.toThrow()
    expect(debug).toHaveBeenCalledWith('remove-lgtm: found labels for issue some-label,some-other-label')
  })

  it('does not issue a removal when lgtm is absent', async () => {
    const prContext = new utils.MockContext(pullReqEvent)

    const observeReq = new utils.ObserveRequest()
    server.use(
      ...prHandlers({}, ['src/file1.txt']),
      utils.defaultBranchTree(),
      http.get(
        `${utils.api}/repos/Codertocat/Hello-World/issues/1`,
        utils.mockResponse(200, issuePayload),
      ),
      http.delete(
        `${utils.api}/repos/Codertocat/Hello-World/issues/1/labels/lgtm`,
        utils.mockResponse(200, null, observeReq),
      ),
    )

    const setFailed = vi.spyOn(core, 'setFailed').mockImplementation(() => {})
    await expect(handlePullReq(prContext)).resolves.not.toThrow()
    await expect(observeReq.notCalled()).resolves.toBe('not called')
    expect(setFailed).not.toHaveBeenCalled()
  })

  it.each(['opened', 'labeled', 'unlabeled'])('leaves lgtm in place on a %s action', async (action) => {
    const prContext = new utils.MockContext({ ...pullReqOpenedEvent, action })

    const payload = structuredClone(issuePayload)
    payload.labels.push({ ...payload.labels[0], name: 'lgtm' })

    // require-matching-label reads the (absent) configuration on these actions; owners-label reads the (empty) OWNERS tree on opened
    const observeReq = new utils.ObserveRequest()
    server.use(
      ...utils.noOrgOrRepoConfigExcept(),
      utils.defaultBranchTree(),
      ...prHandlers({}, ['src/file1.txt']),
      http.get(
        `${utils.api}/repos/Codertocat/Hello-World/issues/1`,
        utils.mockResponse(200, payload),
      ),
      http.delete(
        `${utils.api}/repos/Codertocat/Hello-World/issues/1/labels/lgtm`,
        utils.mockResponse(200, null, observeReq),
      ),
    )

    const setFailed = vi.spyOn(core, 'setFailed').mockImplementation(() => {})
    await expect(handlePullReq(prContext)).resolves.not.toThrow()
    await expect(observeReq.notCalled()).resolves.toBe('not called')
    expect(setFailed).not.toHaveBeenCalled()
  })

  it('fails the run when the labels read fails', async () => {
    const prContext = new utils.MockContext(pullReqEvent)

    const observeReq = new utils.ObserveRequest()
    server.use(
      ...prHandlers({}, ['src/file1.txt']),
      utils.defaultBranchTree(),
      http.get(
        `${utils.api}/repos/Codertocat/Hello-World/issues/1`,
        utils.mockResponse(500, { message: 'boom' }),
      ),
      http.delete(
        `${utils.api}/repos/Codertocat/Hello-World/issues/1/labels/lgtm`,
        utils.mockResponse(200, null, observeReq),
      ),
    )

    const setFailed = vi.spyOn(core, 'setFailed').mockImplementation(() => {})
    await expect(handlePullReq(prContext)).resolves.not.toThrow()
    await expect(observeReq.notCalled()).resolves.toBe('not called')
    expect(setFailed).toHaveBeenCalledTimes(1)
    expect(setFailed).toHaveBeenCalledWith(expect.stringContaining('could not get labels from issue'))
  })

  it('fails the run when the payload has no pull request', async () => {
    const { pull_request: _pullRequest, ...payload } = pullReqEvent
    const prContext = new utils.MockContext(payload)

    const observeReq = new utils.ObserveRequest()
    server.use(
      ...prHandlers({}, ['src/file1.txt']),
      utils.defaultBranchTree(),
      http.get(
        `${utils.api}/repos/Codertocat/Hello-World/issues/1`,
        utils.mockResponse(200, issuePayload, observeReq),
      ),
    )

    const setFailed = vi.spyOn(core, 'setFailed').mockImplementation(() => {})
    await expect(handlePullReq(prContext)).resolves.not.toThrow()
    await expect(observeReq.notCalled()).resolves.toBe('not called')
    expect(setFailed).toHaveBeenCalledWith(expect.stringContaining('github context payload missing pr number'))
  })
})
