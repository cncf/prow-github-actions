import type { FakeGithub } from './fakeGithub'
import { Buffer } from 'node:buffer'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import labelFileContents from '../fixtures/labels/labelFileContentsResp.json'
import pullReqListPulls from '../fixtures/pullReq/pullReqListPulls.json'
import pullReqOpenedEvent from '../fixtures/pullReq/pullReqOpenedEvent.json'
import { start } from './fakeGithub'
import { configReads, helpersFor, queueRead, repo, repoLabels, token } from './helpers'
import { runBundle } from './runBundle'

vi.setConfig({ testTimeout: 30_000 })

// the wip plugin driven through dist/index.js: it syncs do-not-merge/work-in-progress from the payload's
// title, draft flag and labels, and runs right before tide, so a removal merges the pull request in the
// same run (the token's own label write raises no event)
describe('dist/index.js wip', () => {
  let gh: FakeGithub
  const { expectRequests } = helpersFor(() => gh)

  const label = 'do-not-merge/work-in-progress'
  const head = pullReqOpenedEvent.pull_request.head.sha
  const pullRead = `GET ${repo}/pulls/1`
  const bindingRead = `GET ${repo}/commits/${head}/status?per_page=100`
  const merge = `PUT ${repo}/pulls/1/merge`
  const removal = `DELETE ${repo}/issues/1/labels/${encodeURIComponent(label)}`
  const labelsRead = `GET ${repo}/labels?per_page=100`
  const addition = `POST ${repo}/issues/1/labels`

  beforeAll(async () => {
    gh = await start()
  })
  beforeEach(() => gh.mergeQueueFallback({ pullRequestId: 'PR_none', headOid: head, enabled: false }))
  afterEach(() => {
    try {
      gh.assertNoUnexpectedRequests()
    }
    finally {
      gh.reset()
    }
  })
  afterAll(() => gh.close())

  function routeConfig(yaml: string) {
    const file = structuredClone(labelFileContents)
    file.content = Buffer.from(yaml).toString('base64')
    gh.route('GET', `${repo}/contents/${encodeURIComponent('.github/prow.yaml')}`, { status: 200, body: file })
  }

  // the pull request as tide re-reads it once the label is gone: lgtm bound to the head, clean
  function routeCleanPr(labels: string[]) {
    const pr = structuredClone(pullReqListPulls[0])
    gh.commitStatuses(repo, head, [{ context: 'prow/lgtm', state: 'success' }])
    gh.route('GET', `${repo}/pulls/1`, { status: 200, body: { ...pr, labels: labels.map(name => ({ name })), mergeable: true, mergeable_state: 'clean', head: { sha: head } } })
    gh.route('PUT', `${repo}/pulls/1/merge`, { status: 200, body: { merged: true } })
  }

  function run(action: string, pr: { title: string, draft?: boolean, labels: string[] }) {
    const payload = structuredClone(pullReqOpenedEvent) as Record<string, any>
    payload.action = action
    payload.pull_request.title = pr.title
    payload.pull_request.draft = pr.draft ?? false
    payload.pull_request.labels = pr.labels.map(name => ({ name }))
    return runBundle({ eventName: 'pull_request', payload, inputs: token, apiUrl: gh.url })
  }

  it('edited: a title that no longer says WIP loses the label, and tide merges the pull request in the same run', async () => {
    routeConfig('wip: {}\ntide:\n  labels: [lgtm]\n')
    gh.route('DELETE', `${repo}/issues/1/labels/${encodeURIComponent(label)}`, { status: 200, body: [] })
    routeCleanPr(['lgtm'])

    const result = await run('edited', { title: 'Update the README', labels: ['lgtm', label] })

    expect(result.status, result.stdout).toBe(0)
    expect(result.errors).toEqual([])
    expect(result.stdout).toContain(`wip: #1 is no longer a work in progress, removing ${label}`)
    expect(result.stdout).toContain('merged pr #1')
    expectRequests(configReads({ repo: '.github/prow.yaml' }), [removal, pullRead, bindingRead, queueRead, merge])
  })

  it('edited: a WIP title already carrying the label makes no write, and tide stays blocked', async () => {
    routeConfig('wip: {}\ntide:\n  labels: [lgtm]\n')
    routeCleanPr(['lgtm', label])

    const result = await run('edited', { title: 'WIP: Update the README', labels: ['lgtm', label] })

    expect(result.status, result.stdout).toBe(0)
    expect(result.errors).toEqual([])
    expect(result.stdout).toContain(`skipping pr #1: blocked by ${label}`)
    expectRequests(configReads({ repo: '.github/prow.yaml' }), [pullRead, queueRead])
  })

  it('converted_to_draft: adds the label once the repository has it', async () => {
    routeConfig('wip: {}\n')
    gh.route('GET', `${repo}/labels`, repoLabels(label))
    gh.route('POST', `${repo}/issues/1/labels`, { status: 200, body: [] })

    const result = await run('converted_to_draft', { title: 'Update the README', draft: true, labels: [] })

    expect(result.status, result.stdout).toBe(0)
    expect(result.errors).toEqual([])
    expect(gh.requestsMatching('POST', /\/issues\/1\/labels$/).map(r => r.body)).toEqual([{ labels: [label] }])
    expectRequests(configReads({ repo: '.github/prow.yaml' }), [labelsRead, addition])
  })

  it('converted_to_draft: fails the run when the repository lacks the label (run label-sync)', async () => {
    routeConfig('wip: {}\n')
    gh.route('GET', `${repo}/labels`, repoLabels('lgtm'))

    const result = await run('converted_to_draft', { title: 'Update the README', draft: true, labels: [] })

    expect(result.status).not.toBe(0)
    expect(result.errors.join('\n')).toContain(label)
    expect(gh.requestsMatching('POST', /./)).toEqual([])
  })

  it('without a wip section adds the label with the defaults', async () => {
    routeConfig('tide:\n  labels: [lgtm]\n')
    gh.route('GET', `${repo}/labels`, repoLabels(label))
    gh.route('POST', `${repo}/issues/1/labels`, { status: 200, body: [] })

    const result = await run('converted_to_draft', { title: 'WIP: Update the README', draft: true, labels: [] })

    expect(result.status, result.stdout).toBe(0)
    expect(result.errors).toEqual([])
    expectRequests(configReads({ repo: '.github/prow.yaml' }), [labelsRead, addition])
  })
})

// the wip step of the sweep job and the wip label in the label-sync catalog, driven through dist/index.js
describe('dist/index.js wip in the scheduled jobs', () => {
  let gh: FakeGithub

  const label = 'do-not-merge/work-in-progress'

  beforeAll(async () => {
    gh = await start()
  })
  beforeEach(() => gh.mergeQueueFallback({ pullRequestId: 'PR_none', headOid: 'sha1', enabled: false }))
  afterEach(() => gh.reset())
  afterAll(() => gh.close())

  function routeConfig(yaml: string) {
    const file = structuredClone(labelFileContents)
    file.content = Buffer.from(yaml).toString('base64')
    gh.route('GET', `${repo}/contents/${encodeURIComponent('.github/prow.yaml')}`, { status: 200, body: file })
  }

  function listed(number: number, title: string, overrides: Record<string, unknown> = {}) {
    const stamp = new Date().toISOString()
    return {
      ...structuredClone(pullReqListPulls[0]),
      number,
      title,
      labels: [],
      created_at: stamp,
      updated_at: stamp,
      requested_reviewers: [],
      assignees: [],
      draft: false,
      mergeable: true,
      mergeable_state: 'clean',
      head: { sha: `sha${number}`, repo: { full_name: 'dave/Hello-World' } },
      base: { ref: 'master', sha: 'basesha' },
      ...overrides,
    }
  }

  it('sweep: adds the label to a WIP title and leaves a ready pull request alone', async () => {
    // no wip section: the defaults apply
    routeConfig('tide:\n  labels: [lgtm]\n')
    const wip = listed(1, '[WIP] fork change')
    const ready = listed(2, 'fork change')
    gh.route('GET', new RegExp(`^${repo}/pulls\\?`), req => ({ status: 200, body: new URL(req.path, gh.url).searchParams.get('page') === '1' ? [wip, ready] : [] }))
    gh.route('GET', `${repo}/pulls/1`, { status: 200, body: { ...wip, labels: [{ name: label }] } })
    gh.route('GET', `${repo}/pulls/2`, { status: 200, body: ready })
    gh.route('GET', `${repo}/labels`, repoLabels(label))
    gh.route('POST', `${repo}/issues/1/labels`, { status: 200, body: [] })

    const result = await runBundle({ eventName: 'schedule', payload: {}, inputs: { ...token, jobs: 'sweep' }, apiUrl: gh.url })

    expect(result.status, result.stdout).toBe(0)
    expect(result.errors).toEqual([])
    expect(gh.requestsMatching('POST', /\/issues\/\d+\/labels$/).map(r => [r.path, r.body])).toEqual([[`${repo}/issues/1/labels`, { labels: [label] }]])
    expect(result.stdout).toContain('sweep: #1 evaluated')
    expect(result.stdout).toContain('sweep: #2 evaluated')
  })

  it('label-sync: creates the configured wip label', async () => {
    routeConfig('wip:\n  label: wip\n  title_regexp: "^DRAFT"\n')
    gh.route('GET', `${repo}/labels`, { status: 200, body: [] })
    gh.route('POST', `${repo}/labels`, { status: 201, body: {} })

    const result = await runBundle({ eventName: 'workflow_dispatch', payload: {}, inputs: { ...token, jobs: 'label-sync' }, apiUrl: gh.url })

    expect(result.status, result.stdout).toBe(0)
    expect(result.errors).toEqual([])
    const names = gh.requestsMatching('POST', /\/labels$/).map(r => (r.body as { name: string }).name)
    expect(names).toContain('wip')
    expect(names).not.toContain(label)
  })

  it('label-sync: creates do-not-merge/work-in-progress with its built-in color by default', async () => {
    routeConfig('wip: {}\n')
    gh.route('GET', `${repo}/labels`, { status: 200, body: [] })
    gh.route('POST', `${repo}/labels`, { status: 201, body: {} })

    const result = await runBundle({ eventName: 'workflow_dispatch', payload: {}, inputs: { ...token, jobs: 'label-sync' }, apiUrl: gh.url })

    expect(result.status, result.stdout).toBe(0)
    expect(gh.requestsMatching('POST', /\/labels$/).find(r => (r.body as { name: string }).name === label)!.body).toEqual({
      name: label,
      color: 'e11d21',
      description: 'Indicates that a PR should not merge because it is a work in progress.',
    })
  })
})
