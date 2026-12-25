import * as core from '@actions/core'
import { http } from 'msw'
import { setupServer } from 'msw/node'
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { okToTestOnPullRequest } from '../../src/issueComment/trigger'
import { approveOnPullRequest } from '../../src/plugins/approve'
import { blunderbuss } from '../../src/plugins/blunderbuss'
import { claOnPullRequest } from '../../src/plugins/cla'
import { lgtmOnPullRequest } from '../../src/plugins/lgtmBinding'
import { ownersLabel } from '../../src/plugins/ownersLabel'
import { requireMatchingLabel } from '../../src/plugins/requireMatchingLabel'
import { tideOnPullRequest } from '../../src/plugins/tide'
import { bodyCommandsOnPullRequest, handlePullReq, pullRequestHandlers } from '../../src/pullReq/handlePullReq'

import issuePayload from '../fixtures/issues/issue.json'
import prOpenedEvent from '../fixtures/pullReq/pullReqOpenedEvent.json'

import * as utils from '../testUtils'

const server = setupServer()
utils.failTestOnUnhandledRequests(server)
beforeAll(() =>
  server.listen(utils.failOnUnhandledRequest),
)
const registeredHandlers = [...pullRequestHandlers]
beforeEach(() => {
  pullRequestHandlers.length = 0
})
afterEach(() => server.resetHandlers())
afterAll(() => server.close())

it('registers body-commands, require-matching-label, cla, owners-label, blunderbuss, lgtm, approve, ok-to-test and tide, in that order', () => {
  expect(registeredHandlers).toEqual([bodyCommandsOnPullRequest, requireMatchingLabel, claOnPullRequest, ownersLabel, blunderbuss, lgtmOnPullRequest, approveOnPullRequest, okToTestOnPullRequest, tideOnPullRequest])
})

// the lgtm PR job only acts on new commits; the fixture is an `opened` event
const prSynchronizeEvent = { ...prOpenedEvent, action: 'synchronize' }

function serveLgtmRemoval() {
  const payload = structuredClone(issuePayload)
  payload.labels.push({ ...payload.labels[0], name: 'lgtm' })
  const getReq = new utils.ObserveRequest()
  server.use(
    http.get(
      `${utils.api}/repos/Codertocat/Hello-World/issues/1`,
      utils.mockResponse(200, payload, getReq),
    ),
  )
  const deleteReq = new utils.ObserveRequest()
  server.use(
    http.delete(
      `${utils.api}/repos/Codertocat/Hello-World/issues/1/labels/lgtm`,
      utils.mockResponse(200, null, deleteReq),
    ),
  )
  return { getReq, deleteReq }
}

it('does not fail when no jobs are configured but a pull_request handler is registered', async () => {
  const spy = vi.spyOn(core, 'setFailed').mockImplementation(() => {})
  const handler = vi.fn().mockResolvedValue(undefined)
  pullRequestHandlers.push(handler)

  utils.setupActionsEnv('/assign')

  const runContext = new utils.MockContext({ ...prOpenedEvent, action: 'labeled' })

  await handlePullReq(runContext)
  expect(handler).toHaveBeenCalledWith(runContext)
  expect(spy).not.toHaveBeenCalled()
})

it('dispatches jobs delimited by newlines', async () => {
  utils.setupJobsEnv('lgtm\n')
  const runContext = new utils.MockContext(prSynchronizeEvent)
  const { deleteReq } = serveLgtmRemoval()

  const setFailed = vi.spyOn(core, 'setFailed').mockImplementation(() => {})
  await expect(handlePullReq(runContext)).resolves.toBeUndefined()
  await expect(deleteReq.called()).resolves.toBe('called')
  expect(setFailed).not.toHaveBeenCalled()
})

it('dispatches jobs delimited by newlines and extra spaces', async () => {
  utils.setupJobsEnv('lgtm  pr-labeler\n')
  const runContext = new utils.MockContext(prSynchronizeEvent)
  const { deleteReq } = serveLgtmRemoval()

  const setFailed = vi.spyOn(core, 'setFailed').mockImplementation(() => {})
  await expect(handlePullReq(runContext)).resolves.toBeUndefined()
  await expect(deleteReq.called()).resolves.toBe('called')
  expect(setFailed).toHaveBeenCalledWith(
    expect.stringContaining('could not execute pr-labeler'),
  )
})

it('matches job names case-insensitively', async () => {
  utils.setupJobsEnv('LGTM')
  const runContext = new utils.MockContext(prSynchronizeEvent)
  const { deleteReq } = serveLgtmRemoval()

  const setFailed = vi.spyOn(core, 'setFailed').mockImplementation(() => {})
  await expect(handlePullReq(runContext)).resolves.toBeUndefined()
  await expect(deleteReq.called()).resolves.toBe('called')
  expect(setFailed).not.toHaveBeenCalled()
})

it('logs that the lgtm job runs on synchronize before removing the label', async () => {
  utils.setupJobsEnv('lgtm')
  const runContext = new utils.MockContext(prSynchronizeEvent)
  const { deleteReq } = serveLgtmRemoval()
  const debug = vi.spyOn(core, 'debug')

  await expect(handlePullReq(runContext)).resolves.toBeUndefined()
  await expect(deleteReq.called()).resolves.toBe('called')
  expect(debug).toHaveBeenCalledWith('running pr lgtm new commit job')
  expect(debug).not.toHaveBeenCalledWith(expect.stringContaining('skipping pr lgtm job'))
})

it.each(['opened', 'reopened', 'labeled', 'unlabeled', 'ready_for_review', 'edited', 'closed'])(
  'lgtm job does not touch the pr on a %s action',
  async (action) => {
    utils.setupJobsEnv('lgtm')
    const runContext = new utils.MockContext({ ...prOpenedEvent, action })
    const { getReq, deleteReq } = serveLgtmRemoval()
    const debug = vi.spyOn(core, 'debug')

    const setFailed = vi.spyOn(core, 'setFailed').mockImplementation(() => {})
    await expect(handlePullReq(runContext)).resolves.toBeUndefined()
    await expect(deleteReq.notCalled()).resolves.toBe('not called')
    expect(getReq.ref).toBeNull()
    expect(setFailed).not.toHaveBeenCalled()
    // the skip names the activity type so a run log says why lgtm stayed in place
    expect(debug).toHaveBeenCalledWith(`skipping pr lgtm job: ${action} pushes no new commits`)
    expect(debug).not.toHaveBeenCalledWith('running pr lgtm new commit job')
  },
)

it('still fails on an unknown job name when the lgtm job is skipped', async () => {
  utils.setupJobsEnv('lgtm pr-labeler')
  const runContext = new utils.MockContext({ ...prOpenedEvent, action: 'labeled' })
  const { deleteReq } = serveLgtmRemoval()

  const setFailed = vi.spyOn(core, 'setFailed').mockImplementation(() => {})
  await expect(handlePullReq(runContext)).resolves.toBeUndefined()
  await expect(deleteReq.notCalled()).resolves.toBe('not called')
  expect(setFailed).toHaveBeenCalledWith(
    expect.stringContaining('could not execute pr-labeler'),
  )
})

it('runs the registered pull_request handlers before the jobs', async () => {
  utils.setupJobsEnv('lgtm')
  const runContext = new utils.MockContext({ ...prOpenedEvent, action: 'labeled' })
  const handler = vi.fn().mockResolvedValue(undefined)
  pullRequestHandlers.push(handler)

  const setFailed = vi.spyOn(core, 'setFailed').mockImplementation(() => {})
  await expect(handlePullReq(runContext)).resolves.toBeUndefined()
  expect(handler).toHaveBeenCalledWith(runContext)
  expect(setFailed).not.toHaveBeenCalled()
})

it('runs the registered handlers one after the other in registration order', async () => {
  utils.setupActionsEnv('/assign')
  const runContext = new utils.MockContext({ ...prOpenedEvent, action: 'labeled' })
  const order: string[] = []
  pullRequestHandlers.push(
    async () => {
      order.push('first:start')
      await new Promise(resolve => setTimeout(resolve, 20))
      order.push('first:end')
    },
    async () => {
      order.push('second')
    },
  )

  await expect(handlePullReq(runContext)).resolves.toBeUndefined()
  expect(order).toEqual(['first:start', 'first:end', 'second'])
})

it('keeps running the later handlers when an earlier one rejects', async () => {
  utils.setupActionsEnv('/assign')
  const runContext = new utils.MockContext({ ...prOpenedEvent, action: 'labeled' })
  const later = vi.fn().mockResolvedValue(undefined)
  pullRequestHandlers.push(vi.fn().mockRejectedValue(new Error('plugin boom')), later)

  const setFailed = vi.spyOn(core, 'setFailed').mockImplementation(() => {})
  await expect(handlePullReq(runContext)).resolves.toBeUndefined()
  expect(later).toHaveBeenCalledWith(runContext)
  expect(setFailed).toHaveBeenCalledWith('error handling pull_request event: plugin boom')
})

it('fails the run when a registered pull_request handler rejects', async () => {
  utils.setupJobsEnv('lgtm')
  const runContext = new utils.MockContext({ ...prOpenedEvent, action: 'labeled' })
  pullRequestHandlers.push(vi.fn().mockRejectedValue(new Error('plugin boom')))

  const setFailed = vi.spyOn(core, 'setFailed').mockImplementation(() => {})
  await expect(handlePullReq(runContext)).resolves.toBeUndefined()
  expect(setFailed).toHaveBeenCalledWith('error handling pull_request event: plugin boom')
})

it.each(['synchronize', 'reopened'])('ok-to-test approves the pending runs of a labeled pull request on %s', async (action) => {
  utils.setupActionsEnv('/assign')
  const event = structuredClone(prOpenedEvent)
  event.action = action
  event.pull_request.labels.push({ name: 'ok-to-test' } as never)
  pullRequestHandlers.push(okToTestOnPullRequest)
  const approved: number[] = []
  server.use(
    http.get(`${utils.api}/repos/Codertocat/Hello-World/actions/runs`, ({ request }) => {
      expect(new URL(request.url).searchParams.get('head_sha')).toBe('ec26c3e57ca3a959ca5aad62de7213c562f8c821')
      return new Response(JSON.stringify({ total_count: 2, workflow_runs: [
        { id: 8, name: 'CI', path: '.github/workflows/ci.yml', status: 'action_required', conclusion: 'action_required' },
        { id: 2, name: 'Docs', path: '.github/workflows/docs.yml', status: 'completed', conclusion: 'success' },
      ] }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }),
    http.post(`${utils.api}/repos/Codertocat/Hello-World/actions/runs/:id/approve`, ({ params }) => {
      approved.push(Number(params.id))
      return new Response(null, { status: 201 })
    }),
  )
  const setFailed = vi.spyOn(core, 'setFailed').mockImplementation(() => {})

  await expect(handlePullReq(new utils.MockContext(event))).resolves.toBeUndefined()

  expect(approved).toEqual([8])
  expect(setFailed).not.toHaveBeenCalled()
})

it.each(['synchronize', 'opened', 'labeled'])('ok-to-test makes no Actions call without the label on %s', async (action) => {
  utils.setupActionsEnv('/assign')
  pullRequestHandlers.push(okToTestOnPullRequest)
  const runs = new utils.ObserveRequest()
  server.use(http.get(`${utils.api}/repos/Codertocat/Hello-World/actions/runs`, utils.mockResponse(200, { total_count: 0, workflow_runs: [] }, runs)))

  await expect(handlePullReq(new utils.MockContext({ ...prOpenedEvent, action }))).resolves.toBeUndefined()

  await expect(runs.notCalled()).resolves.toBe('not called')
})

it('runs pull_request body commands on opened with pull_request context so /cc works', async () => {
  utils.setupActionsEnv('/cc /hold')
  pullRequestHandlers.push(bodyCommandsOnPullRequest)
  const repoUrl = `${utils.api}/repos/Codertocat/Hello-World`
  const observeReviewers = new utils.ObserveRequest()
  const observeHold = new utils.ObserveRequest()
  server.use(
    ...utils.noOrgOrRepoConfigExcept(),
    http.get(`${utils.api}/orgs/Codertocat/members/octocat`, utils.mockResponse(204)),
    http.post(`${repoUrl}/pulls/1/requested_reviewers`, utils.mockResponse(201, {}, observeReviewers)),
    http.get(`${repoUrl}/labels`, utils.mockResponse(200, [{ name: 'do-not-merge/hold' }])),
    http.post(`${repoUrl}/issues/1/labels`, utils.mockResponse(200, [], observeHold)),
  )

  const event = structuredClone(prOpenedEvent)
  event.action = 'opened'
  event.pull_request.body = '/cc @octocat\n/hold'
  const setFailed = vi.spyOn(core, 'setFailed').mockImplementation(() => {})

  await handlePullReq(new utils.MockContext(event))

  await expect(observeReviewers.body()).resolves.toEqual({ reviewers: ['octocat'] })
  await expect(observeHold.body()).resolves.toEqual({ labels: ['do-not-merge/hold'] })
  expect(setFailed).not.toHaveBeenCalled()
})

it('runs body commands on fork pull_request_target opened but ignores null body and non-opened actions', async () => {
  utils.setupActionsEnv('/hold')
  pullRequestHandlers.push(bodyCommandsOnPullRequest)
  const repoUrl = `${utils.api}/repos/Codertocat/Hello-World`
  const observeHold = new utils.ObserveRequest()
  server.use(
    ...utils.noOrgOrRepoConfigExcept(),
    http.get(`${repoUrl}/labels`, utils.mockResponse(200, [{ name: 'do-not-merge/hold' }])),
    http.post(`${repoUrl}/issues/1/labels`, utils.mockResponse(200, [], observeHold)),
  )

  const forkTarget = structuredClone(prOpenedEvent)
  forkTarget.pull_request.head.repo.full_name = 'octocat/Hello-World'
  forkTarget.pull_request.body = '/hold'
  const forkContext = new utils.MockContext(forkTarget)
  forkContext.eventName = 'pull_request_target'

  const nullBody = structuredClone(prOpenedEvent)
  nullBody.pull_request.body = null as unknown as string
  const edited = structuredClone(prOpenedEvent)
  edited.action = 'edited'
  edited.pull_request.body = '/hold'
  const setFailed = vi.spyOn(core, 'setFailed').mockImplementation(() => {})

  await handlePullReq(forkContext)
  await handlePullReq(new utils.MockContext(nullBody))
  await handlePullReq(new utils.MockContext(edited))

  await expect(observeHold.body()).resolves.toEqual({ labels: ['do-not-merge/hold'] })
  expect(setFailed).not.toHaveBeenCalled()
})

it('stops subsequent opened handlers when a PR body /close closes the pull request', async () => {
  utils.setupActionsEnv('/close')
  const later = vi.fn().mockResolvedValue(undefined)
  pullRequestHandlers.push(bodyCommandsOnPullRequest, later)
  const repoUrl = `${utils.api}/repos/Codertocat/Hello-World`
  const observePatch = new utils.ObserveRequest()
  server.use(
    ...utils.noOrgOrRepoConfigExcept(),
    http.patch(`${repoUrl}/issues/1`, utils.mockResponse(200, { state: 'closed' }, observePatch)),
  )

  const event = structuredClone(prOpenedEvent)
  event.action = 'opened'
  event.pull_request.body = '/close'
  const setFailed = vi.spyOn(core, 'setFailed').mockImplementation(() => {})

  await handlePullReq(new utils.MockContext(event))

  await expect(observePatch.body()).resolves.toEqual({ state: 'closed' })
  expect(later).not.toHaveBeenCalled()
  expect(setFailed).not.toHaveBeenCalled()
})
