import { Buffer } from 'node:buffer'
import * as core from '@actions/core'
import { http } from 'msw'
import { setupServer } from 'msw/node'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import { handleIssues } from '../../src/issues/handleIssues'
import issuesLabeledEvent from '../fixtures/issues/issuesLabeledEvent.json'
import labelFileContents from '../fixtures/labels/labelFileContentsResp.json'
import * as utils from '../testUtils'
import { repo } from '../utils/ownersFixtures'

const server = setupServer()
utils.failTestOnUnhandledRequests(server)
beforeAll(() => server.listen(utils.failOnUnhandledRequest))
afterEach(() => {
  server.resetHandlers()
  server.events.removeAllListeners()
})
afterAll(() => server.close())

// the fixture is a `labeled` event on Codertocat/Hello-World issue #1; the body is what an
// issue template would pre-fill
function issueOpenedEvent(body: string) {
  const payload: Record<string, any> = structuredClone(issuesLabeledEvent)
  payload.action = 'opened'
  payload.issue.body = body
  delete payload.label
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

const kindLabel = 'labels:\n  kind: [feature, cleanup]\n'
const kindRule = 'require_matching_label:\n  - regexp: ^kind/\n    missing_label: needs-kind\n    missing_comment: Please add a kind label.\n'

describe('the body of a newly opened issue', () => {
  it('runs its /kind command before the require_matching_label rules, so no needs-kind follows', async () => {
    utils.setupActionsEnv('/kind')
    serveConfig(`${kindLabel}${kindRule}`)
    const postedLabels = new utils.ObserveRequest()
    const postedComment = new utils.ObserveRequest()
    server.use(
      utils.repoHasLabels(['kind/feature', 'kind/cleanup', 'needs-kind']),
      http.post(`${repo}/issues/1/labels`, utils.mockResponse(200, [], postedLabels)),
      http.get(`${repo}/issues/1`, utils.mockResponse(200, { labels: [{ name: 'kind/feature' }] })),
      http.get(`${repo}/issues/1/comments`, utils.mockResponse(200, [])),
      http.post(`${repo}/issues/1/comments`, utils.mockResponse(201, {}, postedComment)),
    )
    const setFailed = vi.spyOn(core, 'setFailed').mockImplementation(() => {})

    await handleIssues(new utils.MockContext(issueOpenedEvent('Opening this with a template.\n/kind feature')))

    expect(await postedLabels.body()).toEqual({ labels: ['kind/feature'] })
    // the rules run twice (the post-command sweep and the issues handler) and find the label both times
    expect(postedComment.ref).toBeNull()
    expect(setFailed).not.toHaveBeenCalled()
  })

  it('runs nothing for a command inside an HTML comment, which the template uses as a hint', async () => {
    utils.setupActionsEnv('/kind')
    serveConfig(kindLabel)
    const calls: string[] = []
    server.events.on('request:start', ({ request }) => {
      calls.push(`${request.method} ${new URL(request.url).pathname}`)
    })
    server.use(utils.repoHasLabels(['kind/feature']))
    const setFailed = vi.spyOn(core, 'setFailed').mockImplementation(() => {})

    await handleIssues(new utils.MockContext(issueOpenedEvent('<!-- To categorise this issue, write\n  /kind feature\n-->')))

    expect(calls.filter(call => !call.startsWith('GET'))).toEqual([])
    expect(setFailed).not.toHaveBeenCalled()
  })

  it('refuses an unauthorized body command as it refuses the comment, with the author as the commenter', async () => {
    utils.setupActionsEnv('/kind')
    serveConfig(`${kindLabel}authorization:\n  labels: collaborators\n`)
    server.use(http.get(`${repo}/collaborators/Codertocat`, utils.mockResponse(404)))
    const setFailed = vi.spyOn(core, 'setFailed').mockImplementation(() => {})
    vi.spyOn(core, 'error').mockImplementation(() => {})

    await handleIssues(new utils.MockContext(issueOpenedEvent('/kind feature')))

    expect(setFailed).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('Codertocat is not authorized to run /kind: authorization.labels is collaborators'))
  })

  it('runs no body command on an edited issue', async () => {
    utils.setupActionsEnv('/kind')
    serveConfig(kindLabel)
    const calls: string[] = []
    server.events.on('request:start', ({ request }) => {
      calls.push(`${request.method} ${new URL(request.url).pathname}`)
    })
    const payload = issueOpenedEvent('/kind feature')
    payload.action = 'edited'

    await handleIssues(new utils.MockContext(payload))

    expect(calls).toEqual([])
  })

  it('does not fail on an empty prow-commands, which is the comment path only', async () => {
    utils.setupActionsEnv('')
    serveConfig(kindLabel)
    const calls: string[] = []
    server.events.on('request:start', ({ request }) => {
      calls.push(`${request.method} ${new URL(request.url).pathname}`)
    })
    const setFailed = vi.spyOn(core, 'setFailed').mockImplementation(() => {})

    await handleIssues(new utils.MockContext(issueOpenedEvent('/kind feature')))

    expect(calls.filter(call => !call.startsWith('GET'))).toEqual([])
    expect(setFailed).not.toHaveBeenCalled()
  })

  it('leaves a pull request that also arrives as an issues event to the pull_request handler', async () => {
    utils.setupActionsEnv('/kind')
    serveConfig(kindLabel)
    const calls: string[] = []
    server.events.on('request:start', ({ request }) => {
      calls.push(`${request.method} ${new URL(request.url).pathname}`)
    })
    const payload = issueOpenedEvent('/kind feature')
    payload.issue.pull_request = { url: `${utils.api}/repos/Codertocat/Hello-World/pulls/1` }

    await handleIssues(new utils.MockContext(payload))

    expect(calls.filter(call => !call.startsWith('GET'))).toEqual([])
  })
})
