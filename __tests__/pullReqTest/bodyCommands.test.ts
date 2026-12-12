import { Buffer } from 'node:buffer'
import * as core from '@actions/core'
import { http } from 'msw'
import { setupServer } from 'msw/node'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { handlePullReq, pullRequestHandlers } from '../../src/pullReq/handlePullReq'
import labelFileContents from '../fixtures/labels/labelFileContentsResp.json'
import prOpenedEvent from '../fixtures/pullReq/pullReqOpenedEvent.json'
import * as utils from '../testUtils'
import { repo } from '../utils/ownersFixtures'

const server = setupServer()
utils.failTestOnUnhandledRequests(server)
beforeAll(() => server.listen(utils.failOnUnhandledRequest))
beforeEach(() => {
  // the body commands and one recording handler: the plugins have their own tests
  pullRequestHandlers.length = 0
})
afterEach(() => {
  server.resetHandlers()
  server.events.removeAllListeners()
  pullRequestHandlers.length = 0
})
afterAll(() => server.close())

// the body a pull request template would pre-fill; `merge_on_events: false` keeps the
// post-command merge evaluation out of these tests
function pullRequestOpened(body: string, action = 'opened') {
  const payload: Record<string, any> = structuredClone(prOpenedEvent)
  payload.action = action
  payload.pull_request.body = body
  return payload
}

function serveConfig(yamlText: string) {
  const file = structuredClone(labelFileContents)
  file.content = Buffer.from(yamlText).toString('base64')
  server.use(
    http.get(utils.contentsUrl('.github/prow.yaml'), utils.mockResponse(200, file)),
    ...utils.noOrgOrRepoConfigExcept('.github/prow.yaml'),
  )
}

function recordRequests() {
  const calls: string[] = []
  server.events.on('request:start', ({ request }) => {
    calls.push(`${request.method} ${new URL(request.url).pathname}`)
  })
  return calls
}

const config = 'tide:\n  merge_on_events: false\n'

describe('the body of a newly opened pull request', () => {
  it('runs its /hold before the registered handlers, so they read the label it applied', async () => {
    utils.setupActionsEnv('/hold')
    serveConfig(config)
    const postedLabels = new utils.ObserveRequest()
    server.use(
      utils.repoHasLabels(['do-not-merge/hold']),
      http.post(`${repo}/issues/1/labels`, utils.mockResponse(200, [], postedLabels)),
    )
    const calls = recordRequests()
    let seenByHandler: string[] = []
    pullRequestHandlers.push(async () => {
      seenByHandler = [...calls]
    })
    const setFailed = vi.spyOn(core, 'setFailed').mockImplementation(() => {})
    const context = new utils.MockContext(pullRequestOpened('/hold while the API settles'))
    context.eventName = 'pull_request'

    await handlePullReq(context)

    expect(await postedLabels.body()).toEqual({ labels: ['do-not-merge/hold'] })
    expect(seenByHandler).toContain(`POST /repos/Codertocat/Hello-World/issues/1/labels`)
    expect(setFailed).not.toHaveBeenCalled()
  })

  it('runs no body command on a synchronize', async () => {
    utils.setupActionsEnv('/hold')
    serveConfig(config)
    const calls = recordRequests()
    const payload = pullRequestOpened('/hold', 'synchronize')
    const setFailed = vi.spyOn(core, 'setFailed').mockImplementation(() => {})

    await handlePullReq(new utils.MockContext(payload))

    expect(calls).toEqual([])
    expect(setFailed).not.toHaveBeenCalled()
  })

  it('runs no body command for a fork pull request under pull_request, where the token is read-only', async () => {
    utils.setupActionsEnv('/hold')
    serveConfig(config)
    const calls = recordRequests()
    const notice = vi.spyOn(core, 'notice').mockImplementation(() => {})
    const payload = pullRequestOpened('/hold')
    payload.pull_request.head.repo.full_name = 'someone/Hello-World'
    const context = new utils.MockContext(payload)
    context.eventName = 'pull_request'

    await handlePullReq(context)

    expect(calls).toEqual([])
    expect(notice).toHaveBeenCalledWith(expect.stringContaining('the token is read-only'))
  })

  it('runs the body command of a fork pull request under pull_request_target', async () => {
    utils.setupActionsEnv('/hold')
    serveConfig(config)
    const postedLabels = new utils.ObserveRequest()
    server.use(
      utils.repoHasLabels(['do-not-merge/hold']),
      http.post(`${repo}/issues/1/labels`, utils.mockResponse(200, [], postedLabels)),
    )
    const payload = pullRequestOpened('/hold')
    payload.pull_request.head.repo.full_name = 'someone/Hello-World'
    const context = new utils.MockContext(payload)
    context.eventName = 'pull_request_target'
    const setFailed = vi.spyOn(core, 'setFailed').mockImplementation(() => {})

    await handlePullReq(context)

    expect(await postedLabels.body()).toEqual({ labels: ['do-not-merge/hold'] })
    expect(setFailed).not.toHaveBeenCalled()
  })
})
