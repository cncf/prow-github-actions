import type { FakeGithub } from './fakeGithub'
import { Buffer } from 'node:buffer'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import issuesLabeledEvent from '../fixtures/issues/issuesLabeledEvent.json'
import labelFileContents from '../fixtures/labels/labelFileContentsResp.json'
import pullReqOpenedEvent from '../fixtures/pullReq/pullReqOpenedEvent.json'
import { start } from './fakeGithub'
import { helpersFor, repo, repoLabels, token } from './helpers'
import { runBundle } from './runBundle'

vi.setConfig({ testTimeout: 30_000 })

function yamlFile(text: string) {
  const file = structuredClone(labelFileContents)
  file.content = Buffer.from(text).toString('base64')
  return file
}

function issueOpened(body: string | null) {
  const payload = structuredClone(issuesLabeledEvent) as Record<string, unknown> & { action: string, issue: Record<string, unknown> }
  payload.action = 'opened'
  payload.issue.body = body
  payload.issue.labels = []
  return payload
}

function pullOpened(body: string | null, overrides: Record<string, unknown> = {}) {
  const payload = structuredClone(pullReqOpenedEvent) as Record<string, unknown> & { action: string, pull_request: Record<string, unknown> }
  payload.action = 'opened'
  payload.pull_request.body = body
  payload.pull_request.labels = []
  Object.assign(payload.pull_request, overrides)
  return payload
}

describe('dist/index.js issue and pull request body commands', () => {
  let gh: FakeGithub
  const { routeOwners } = helpersFor(() => gh)

  beforeAll(async () => {
    gh = await start()
  })
  afterEach(() => gh.reset())
  afterAll(() => gh.close())

  it('issues opened: /kind runs before require_matching_label so needs-kind is not added', async () => {
    gh.route('GET', '/repos/Codertocat/.project/contents/prow.yaml', {
      status: 200,
      body: yamlFile('labels:\n  kind: [bug]\nrequire_matching_label:\n  - regexp: ^kind/\n    missing_label: needs-kind\n'),
    })
    gh.route('GET', `${repo}/labels`, repoLabels('kind/bug', 'needs-kind'))
    let applied: string[] = []
    gh.route('POST', `${repo}/issues/1/labels`, (req) => {
      const { labels } = req.body as { labels: string[] }
      applied = [...new Set([...applied, ...labels])]
      return { status: 200, body: applied.map(name => ({ name })) }
    })
    gh.route('GET', `${repo}/issues/1`, () => ({ status: 200, body: { labels: applied.map(name => ({ name })) } }))

    const result = await runBundle({
      eventName: 'issues',
      payload: issueOpened('Repro steps\n/kind bug'),
      inputs: { ...token, 'prow-commands': '/kind' },
      apiUrl: gh.url,
    })

    expect(result.status, result.stdout).toBe(0)
    expect(result.errors).toEqual([])
    expect(applied).toEqual(['kind/bug'])
    expect(gh.requestsMatching('POST', /\/comments$/)).toEqual([])
  })

  it('issues edited: body commands are ignored even when prow-commands is configured', async () => {
    const payload = { ...issueOpened('/hold'), action: 'edited' }

    const result = await runBundle({
      eventName: 'issues',
      payload,
      inputs: { ...token, 'prow-commands': '/hold' },
      apiUrl: gh.url,
    })

    expect(result.status, result.stdout).toBe(0)
    expect(result.errors).toEqual([])
    expect(gh.requests).toEqual([])
  })

  it('pull_request opened: executes /kind and /cc before require_matching_label and owners plugins', async () => {
    routeOwners({}, ['x.go'])
    gh.route('GET', '/repos/Codertocat/.project/contents/prow.yaml', {
      status: 200,
      body: yamlFile('labels:\n  kind: [feature]\nrequire_matching_label:\n  - regexp: ^kind/\n    missing_label: needs-kind\n'),
    })
    gh.route('GET', `${repo}/labels`, repoLabels('kind/feature', 'needs-kind'))
    let applied: string[] = []
    gh.route('POST', `${repo}/issues/1/labels`, (req) => {
      const { labels } = req.body as { labels: string[] }
      applied = [...new Set([...applied, ...labels])]
      return { status: 200, body: applied.map(name => ({ name })) }
    })
    gh.route('GET', `${repo}/issues/1`, () => ({ status: 200, body: { labels: applied.map(name => ({ name })) } }))
    gh.route('GET', '/orgs/Codertocat/members/octocat', { status: 204, body: null })
    gh.route('POST', `${repo}/pulls/1/requested_reviewers`, { status: 201, body: {} })

    const result = await runBundle({
      eventName: 'pull_request',
      payload: pullOpened('/kind feature\n/cc @octocat'),
      inputs: { ...token, 'prow-commands': '/kind /cc' },
      apiUrl: gh.url,
    })

    expect(result.status, result.stdout).toBe(0)
    expect(result.errors).toEqual([])
    expect(applied).toEqual(['kind/feature'])
    expect(gh.requestsMatching('POST', /\/requested_reviewers$/)[0].body).toEqual({ reviewers: ['octocat'] })
  })

  it('pull_request_target opened from a fork: executes /hold in the PR body', async () => {
    routeOwners({}, ['x.go'])
    gh.route('GET', `${repo}/labels`, repoLabels('do-not-merge/hold'))
    gh.route('POST', `${repo}/issues/1/labels`, { status: 200, body: [] })

    const payload = pullOpened('/hold', { head: { ...pullReqOpenedEvent.pull_request.head, repo: { full_name: 'octocat/Hello-World' } } })
    const result = await runBundle({
      eventName: 'pull_request_target',
      payload,
      inputs: { ...token, 'prow-commands': '/hold' },
      apiUrl: gh.url,
    })

    expect(result.status, result.stdout).toBe(0)
    expect(result.errors).toEqual([])
    expect(gh.requestsMatching('POST', /\/issues\/1\/labels$/)[0].body).toEqual({ labels: ['do-not-merge/hold'] })
  })

  it('pull_request opened with /lgtm by PR author: refuses self-lgtm and reports the failure', async () => {
    routeOwners({}, ['x.go'])
    gh.route('POST', `${repo}/issues/1/comments`, { status: 201, body: {} })

    const result = await runBundle({
      eventName: 'pull_request',
      payload: pullOpened('/lgtm'),
      inputs: { ...token, 'prow-commands': '/lgtm' },
      apiUrl: gh.url,
    })

    expect(result.status, result.stdout).toBe(1)
    expect(result.errors.some(e => e.includes('you cannot LGTM your own PR.'))).toBe(true)
    expect(gh.requestsMatching('POST', /\/comments$/)[0].body).toEqual({ body: 'you cannot LGTM your own PR.' })
    expect(gh.requestsMatching('POST', /\/labels$/)).toEqual([])
  })

  it('pull_request opened with failing and succeeding commands isolates errors and still runs handlers', async () => {
    gh.route('GET', `${repo}/collaborators/Codertocat`, { status: 404, body: { message: 'Not Found' } })
    gh.route('GET', `${repo}/labels`, repoLabels('do-not-merge/hold'))
    gh.route('POST', `${repo}/issues/1/labels`, { status: 200, body: [] })

    const result = await runBundle({
      eventName: 'pull_request',
      payload: pullOpened('/remove foo\n/hold'),
      inputs: { ...token, 'prow-commands': '/remove /hold' },
      apiUrl: gh.url,
    })

    expect(result.status, result.stdout).toBe(1)
    expect(result.errors.some(e => e.includes('error handling pull_request event: commenter is not authorized to remove a label'))).toBe(true)
    expect(gh.requestsMatching('POST', /\/issues\/1\/labels$/)[0].body).toEqual({ labels: ['do-not-merge/hold'] })
  })

  it('issues opened: ignores commands inside HTML comments from templates', async () => {
    gh.route('GET', '/repos/Codertocat/.project/contents/prow.yaml', {
      status: 200,
      body: yamlFile('labels:\n  kind: [bug, feature]\nrequire_matching_label:\n  - regexp: ^kind/\n    missing_label: needs-kind\n'),
    })
    gh.route('GET', `${repo}/labels`, repoLabels('kind/bug', 'kind/feature', 'needs-kind'))
    let applied: string[] = []
    gh.route('POST', `${repo}/issues/1/labels`, (req) => {
      const { labels } = req.body as { labels: string[] }
      applied = [...new Set([...applied, ...labels])]
      return { status: 200, body: applied.map(name => ({ name })) }
    })
    gh.route('GET', `${repo}/issues/1`, () => ({ status: 200, body: { labels: applied.map(name => ({ name })) } }))

    const result = await runBundle({
      eventName: 'issues',
      payload: issueOpened('<!-- /kind bug -->\n<!--\n/kind bug\n-->\n/kind feature'),
      inputs: { ...token, 'prow-commands': '/kind' },
      apiUrl: gh.url,
    })

    expect(result.status, result.stdout).toBe(0)
    expect(result.errors).toEqual([])
    expect(applied).toEqual(['kind/feature'])
  })

  it('pull_request opened with /close: skips later plugins after closing', async () => {
    gh.route('PATCH', `${repo}/issues/1`, { status: 200, body: { state: 'closed' } })

    const result = await runBundle({
      eventName: 'pull_request',
      payload: pullOpened('/close'),
      inputs: { ...token, 'prow-commands': '/close' },
      apiUrl: gh.url,
    })

    expect(result.status, result.stdout).toBe(0)
    expect(result.errors).toEqual([])
    expect(gh.requestsMatching('PATCH', /\/issues\/1$/)[0].body).toEqual({ state: 'closed' })
    expect(gh.requestsMatching('POST', /\/labels$/)).toEqual([])
    expect(gh.requestsMatching('POST', /\/requested_reviewers$/)).toEqual([])
  })
})
