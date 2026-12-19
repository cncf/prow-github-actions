import { Buffer } from 'node:buffer'
import * as core from '@actions/core'
import { http } from 'msw'
import { setupServer } from 'msw/node'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { bodyCommandsOnIssue, handleIssues, issueEventHandlers } from '../../src/issues/handleIssues'
import { requireMatchingLabel } from '../../src/plugins/requireMatchingLabel'
import issuesLabeledEvent from '../fixtures/issues/issuesLabeledEvent.json'
import labelFileContents from '../fixtures/labels/labelFileContentsResp.json'
import * as utils from '../testUtils'

const server = setupServer()
utils.failTestOnUnhandledRequests(server)
beforeAll(() =>
  server.listen(utils.failOnUnhandledRequest),
)
afterEach(() => server.resetHandlers())
afterAll(() => server.close())

const registeredHandlers = [...issueEventHandlers]

describe('handleIssues', () => {
  beforeEach(() => {
    utils.setupActionsEnv()
    issueEventHandlers.length = 0
  })

  it('registers body-commands before require-matching-label', () => {
    expect(registeredHandlers).toEqual([bodyCommandsOnIssue, requireMatchingLabel])
  })

  it('runs every registered handler with the context', async () => {
    const first = vi.fn().mockResolvedValue(undefined)
    const second = vi.fn().mockResolvedValue(undefined)
    issueEventHandlers.push(first, second)
    const context = new utils.MockContext(issuesLabeledEvent)
    const setFailed = vi.spyOn(core, 'setFailed').mockImplementation(() => {})

    await handleIssues(context)

    expect(first).toHaveBeenCalledWith(context)
    expect(second).toHaveBeenCalledWith(context)
    expect(setFailed).not.toHaveBeenCalled()
  })

  it('fails once with every rejection and still runs the other handlers', async () => {
    const ok = vi.fn().mockResolvedValue(undefined)
    issueEventHandlers.push(
      vi.fn().mockRejectedValue(new Error('first boom')),
      ok,
      vi.fn().mockRejectedValue('second boom'),
    )
    const setFailed = vi.spyOn(core, 'setFailed').mockImplementation(() => {})

    await expect(handleIssues(new utils.MockContext(issuesLabeledEvent))).resolves.toBeUndefined()

    expect(ok).toHaveBeenCalledTimes(1)
    expect(setFailed).toHaveBeenCalledTimes(1)
    expect(setFailed).toHaveBeenCalledWith('error handling issues event: first boom; second boom')
  })

  it('runs body commands before require-matching-label when an issue is opened', async () => {
    utils.setupActionsEnv('/kind')
    issueEventHandlers.push(bodyCommandsOnIssue, requireMatchingLabel)
    const config = structuredClone(labelFileContents)
    config.content = Buffer.from(
      'labels:\n  kind: [bug]\nrequire_matching_label:\n  - regexp: ^kind/\n    missing_label: needs-kind\n',
    ).toString('base64')

    let currentLabels: string[] = []
    const addedLabels: string[][] = []
    const repoUrl = `${utils.api}/repos/Codertocat/Hello-World`
    server.use(
      http.get(utils.contentsUrl('.github/prow.yaml'), utils.mockResponse(200, config)),
      ...utils.noOrgOrRepoConfigExcept('.github/prow.yaml'),
      http.get(`${repoUrl}/labels`, utils.mockResponse(200, [{ name: 'kind/bug' }, { name: 'needs-kind' }])),
      http.get(`${repoUrl}/issues/1`, () => new Response(JSON.stringify({ labels: currentLabels.map(name => ({ name })) }), { status: 200, headers: { 'Content-Type': 'application/json' } })),
      http.post(`${repoUrl}/issues/1/labels`, async ({ request }) => {
        const body = await request.json() as { labels: string[] }
        addedLabels.push(body.labels)
        currentLabels = [...new Set([...currentLabels, ...body.labels])]
        return new Response(JSON.stringify(currentLabels.map(name => ({ name }))), { status: 200, headers: { 'Content-Type': 'application/json' } })
      }),
    )

    const event = structuredClone(issuesLabeledEvent)
    event.action = 'opened'
    event.issue.body = 'Something broke\n/kind bug'
    const setFailed = vi.spyOn(core, 'setFailed').mockImplementation(() => {})

    await handleIssues(new utils.MockContext(event))

    expect(addedLabels).toEqual([['kind/bug']])
    expect(setFailed).not.toHaveBeenCalled()
  })

  it('skips body commands when prow-commands is empty on an opened issue', async () => {
    utils.setupActionsEnv('')
    issueEventHandlers.push(bodyCommandsOnIssue)
    const event = structuredClone(issuesLabeledEvent)
    event.action = 'opened'
    event.issue.body = '/hold'
    const setFailed = vi.spyOn(core, 'setFailed').mockImplementation(() => {})

    await handleIssues(new utils.MockContext(event))

    expect(setFailed).not.toHaveBeenCalled()
  })

  it.each(['reopened', 'edited', 'labeled', 'unlabeled'])('ignores issue body commands on %s', async (action) => {
    utils.setupActionsEnv('/hold')
    issueEventHandlers.push(bodyCommandsOnIssue)
    const event = structuredClone(issuesLabeledEvent)
    event.action = action
    event.issue.body = '/hold'
    const setFailed = vi.spyOn(core, 'setFailed').mockImplementation(() => {})

    await handleIssues(new utils.MockContext(event))

    expect(setFailed).not.toHaveBeenCalled()
  })

  it('ignores null issue body and payloads missing issue or pull_request', async () => {
    utils.setupActionsEnv('/hold')
    issueEventHandlers.push(bodyCommandsOnIssue)
    const nullBodyEvent = structuredClone(issuesLabeledEvent)
    nullBodyEvent.action = 'opened'
    nullBodyEvent.issue.body = null as unknown as string
    const emptyPayload = { action: 'opened' }
    const setFailed = vi.spyOn(core, 'setFailed').mockImplementation(() => {})

    await handleIssues(new utils.MockContext(nullBodyEvent))
    await handleIssues(new utils.MockContext(emptyPayload))

    expect(setFailed).not.toHaveBeenCalled()
  })

  it('treats opened issues as non-PRs for /cc and isolates failing body commands', async () => {
    utils.setupActionsEnv('/cc /remove /hold')
    issueEventHandlers.push(bodyCommandsOnIssue)
    const repoUrl = `${utils.api}/repos/Codertocat/Hello-World`
    const observeComment = new utils.ObserveRequest()
    const observeLabel = new utils.ObserveRequest()
    server.use(
      ...utils.noOrgOrRepoConfigExcept(),
      http.get(`${repoUrl}/collaborators/Codertocat`, utils.mockResponse(404, { message: 'Not Found' })),
      http.get(`${repoUrl}/labels`, utils.mockResponse(200, [{ name: 'do-not-merge/hold' }])),
      http.post(`${repoUrl}/issues/1/comments`, utils.mockResponse(201, {}, observeComment)),
      http.post(`${repoUrl}/issues/1/labels`, utils.mockResponse(200, [], observeLabel)),
    )

    const event = structuredClone(issuesLabeledEvent)
    event.action = 'opened'
    event.issue.body = '/cc\n/remove foo\n/hold'
    const setFailed = vi.spyOn(core, 'setFailed').mockImplementation(() => {})

    await handleIssues(new utils.MockContext(event))

    await expect(observeComment.body()).resolves.toEqual({ body: '`/cc` only applies to pull requests.' })
    await expect(observeLabel.body()).resolves.toEqual({ labels: ['do-not-merge/hold'] })
    expect(setFailed).toHaveBeenCalledWith(expect.stringContaining('error handling issues event: commenter is not authorized to remove a label'))
  })

  it('stops subsequent opened handlers when a body /close closes the issue', async () => {
    utils.setupActionsEnv('/close')
    const later = vi.fn().mockResolvedValue(undefined)
    issueEventHandlers.push(bodyCommandsOnIssue, later)
    const repoUrl = `${utils.api}/repos/Codertocat/Hello-World`
    const observePatch = new utils.ObserveRequest()
    server.use(
      ...utils.noOrgOrRepoConfigExcept(),
      http.patch(`${repoUrl}/issues/1`, utils.mockResponse(200, { state: 'closed' }, observePatch)),
    )

    const event = structuredClone(issuesLabeledEvent)
    event.action = 'opened'
    event.issue.body = '/close'
    const setFailed = vi.spyOn(core, 'setFailed').mockImplementation(() => {})

    await handleIssues(new utils.MockContext(event))

    await expect(observePatch.body()).resolves.toEqual({ state: 'closed' })
    expect(later).not.toHaveBeenCalled()
    expect(setFailed).not.toHaveBeenCalled()
  })

  it('still stops subsequent opened handlers when /close succeeds alongside another failing command', async () => {
    utils.setupActionsEnv('/close /remove')
    const later = vi.fn().mockResolvedValue(undefined)
    issueEventHandlers.push(bodyCommandsOnIssue, later)
    const repoUrl = `${utils.api}/repos/Codertocat/Hello-World`
    const observePatch = new utils.ObserveRequest()
    server.use(
      ...utils.noOrgOrRepoConfigExcept(),
      http.get(`${repoUrl}/collaborators/Codertocat`, utils.mockResponse(404, { message: 'Not Found' })),
      http.patch(`${repoUrl}/issues/1`, utils.mockResponse(200, { state: 'closed' }, observePatch)),
    )

    const event = structuredClone(issuesLabeledEvent)
    event.action = 'opened'
    event.issue.body = '/close\n/remove foo'
    const setFailed = vi.spyOn(core, 'setFailed').mockImplementation(() => {})

    await handleIssues(new utils.MockContext(event))

    await expect(observePatch.body()).resolves.toEqual({ state: 'closed' })
    expect(later).not.toHaveBeenCalled()
    expect(setFailed).toHaveBeenCalledWith(expect.stringContaining('commenter is not authorized to remove a label'))
  })

  it('continues subsequent handlers when /close fails', async () => {
    utils.setupActionsEnv('/close')
    const later = vi.fn().mockResolvedValue(undefined)
    issueEventHandlers.push(bodyCommandsOnIssue, later)
    const repoUrl = `${utils.api}/repos/Codertocat/Hello-World`
    server.use(
      ...utils.noOrgOrRepoConfigExcept(),
      http.patch(`${repoUrl}/issues/1`, utils.mockResponse(500, { message: 'boom' })),
    )

    const event = structuredClone(issuesLabeledEvent)
    event.action = 'opened'
    event.issue.body = '/close'
    const setFailed = vi.spyOn(core, 'setFailed').mockImplementation(() => {})

    await handleIssues(new utils.MockContext(event))

    expect(later).toHaveBeenCalledTimes(1)
    expect(setFailed).toHaveBeenCalledWith(expect.stringContaining('could not close issue'))
  })
})
