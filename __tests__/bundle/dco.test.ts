import type { FakeGithub } from './fakeGithub'
import { Buffer } from 'node:buffer'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import pullReqOpenedEvent from '../fixtures/pullReq/pullReqOpenedEvent.json'
import { start } from './fakeGithub'
import { comment, helpersFor, prComment, repo, token } from './helpers'
import { runBundle } from './runBundle'

vi.setConfig({ testTimeout: 30_000 })

const head = pullReqOpenedEvent.pull_request.head.sha
const yes = 'dco-signoff: yes'
const no = 'dco-signoff: no'

interface CommitOptions {
  login?: string | null
  parents?: number
}

function commit(sha: string, message: string, options: CommitOptions = {}) {
  return {
    sha,
    parents: Array.from({ length: options.parents ?? 1 }, () => ({ sha: 'parent' })),
    author: options.login === null ? null : { login: options.login ?? 'alice', type: 'User' },
    commit: { message },
  }
}

const signed = (sha: string, options: CommitOptions = {}) => commit(sha, `Fix ${sha}\n\nSigned-off-by: Alice <alice@example.com>\n`, options)
const unsigned = (sha: string, options: CommitOptions = {}) => commit(sha, `Fix ${sha}\n\nno trailer\n`, options)

interface Scenario {
  commits?: unknown[]
  status?: number
  labels?: string[]
  labelsStatus?: number
  comments?: unknown[]
  commentsStatus?: number
  deleteCommentStatus?: number
  repoLabels?: string[]
  member?: number
  collaborator?: number
}

// the dco section with the repository's own contributing guide
const dcoConfig = 'dco:\n  contributing_path: docs/contributing.md\n'

describe('dist/index.js dco check', () => {
  let gh: FakeGithub
  const { routeOwners } = helpersFor(() => gh)

  beforeAll(async () => {
    gh = await start()
  })
  beforeEach(() => gh.mergeQueueFallback({ pullRequestId: 'PR_none', headOid: head, enabled: false }))
  afterEach(() => gh.reset())
  afterAll(() => gh.close())

  function config(yaml = dcoConfig) {
    gh.route('GET', '/repos/Codertocat/.project/contents/prow.yaml', {
      status: 200,
      body: { type: 'file', encoding: 'base64', content: Buffer.from(yaml).toString('base64') },
    })
  }

  // every read and write the check may make; a scenario overrides the ones it drives
  function serve(options: Scenario = {}) {
    routeOwners({}, ['src/file1.txt'])
    gh.route('GET', `${repo}/pulls/1/commits`, { status: 200, body: options.commits ?? [signed('aaaaaaa1')] })
    gh.route('POST', /^\/repos\/Codertocat\/Hello-World\/statuses\//, { status: options.status ?? 201, body: {} })
    gh.route('GET', `${repo}/issues/1`, { status: options.labelsStatus ?? 200, body: { number: 1, labels: (options.labels ?? []).map(name => ({ name })) } })
    gh.route('POST', `${repo}/issues/1/labels`, { status: 200, body: [] })
    gh.route('DELETE', /^\/repos\/Codertocat\/Hello-World\/issues\/1\/labels\//, { status: 200, body: [] })
    gh.route('GET', `${repo}/issues/1/comments`, { status: options.commentsStatus ?? 200, body: options.comments ?? [] })
    gh.route('POST', `${repo}/issues/1/comments`, { status: 201, body: {} })
    gh.route('DELETE', /^\/repos\/Codertocat\/Hello-World\/issues\/comments\//, { status: options.deleteCommentStatus ?? 204 })
    gh.route('GET', `${repo}/labels`, { status: 200, body: (options.repoLabels ?? [yes, no]).map(name => ({ name })) })
    gh.route('GET', /^\/orgs\/Codertocat\/members\//, { status: options.member ?? 404 })
    gh.route('GET', /^\/repos\/Codertocat\/Hello-World\/collaborators\//, { status: options.collaborator ?? 404 })
  }

  function run(action = 'synchronize') {
    return runBundle({ eventName: 'pull_request', payload: { ...pullReqOpenedEvent, action }, inputs: token, apiUrl: gh.url })
  }

  function statusBody(): { state: string, context: string, description: string, target_url: string } {
    return gh.requestsMatching('POST', /\/statuses\//)[0].body as { state: string, context: string, description: string, target_url: string }
  }

  function commentBody(): string {
    const sent = gh.requestsMatching('POST', /\/issues\/1\/comments$/)[0].body as { body: string }
    return sent.body
  }

  function labelWrites(method: string): string[] {
    return gh.requestsMatching(method, /\/issues\/1\/labels/).map((request) => {
      const sent = (request.body as { labels?: string[] } | undefined)?.labels?.[0]
      return sent ?? decodeURIComponent(request.path.split('/').pop() ?? '')
    })
  }

  it('opened with every commit signed off: a success status and the yes label, no comment', async () => {
    serve({ commits: [signed('aaaaaaa1'), unsigned('bbbbbbb2', { parents: 2 })] })
    config()

    const result = await run('opened')

    expect(result.status, result.stdout).toBe(0)
    expect(result.errors).toEqual([])
    expect(statusBody()).toEqual({
      state: 'success',
      context: 'dco',
      description: 'All commits have Signed-off-by',
      target_url: 'https://github.com/Codertocat/Hello-World/blob/master/docs/contributing.md',
    })
    expect(gh.requestsMatching('POST', /\/issues\/1\/labels$/).map(r => r.body)).toEqual([{ labels: [yes] }])
    expect(gh.requestsMatching('POST', /\/issues\/1\/comments$/)).toEqual([])
    expect(gh.requestsMatching('DELETE', /./)).toEqual([])
  })

  it('synchronize with an unsigned commit: a failure status, the no label, and one comment that replaces the old one', async () => {
    serve({
      commits: [unsigned('ccccccc3', { login: null })],
      labels: [yes],
      comments: [{ id: 7, body: `old\n\n<!-- prow-github-actions/dco -->`, user: { login: 'github-actions[bot]', type: 'Bot' } }],
    })
    config()

    const result = await run('synchronize')

    expect(result.status, result.stdout).toBe(0)
    expect(result.errors).toEqual([])
    expect(statusBody()).toMatchObject({ state: 'failure', context: 'dco', description: 'Commits in PR missing Signed-off-by' })
    expect(labelWrites('DELETE')).toEqual([yes])
    expect(gh.requestsMatching('POST', /\/issues\/1\/labels$/).map(r => r.body)).toEqual([{ labels: [no] }])
    expect(gh.requestsMatching('DELETE', /\/issues\/comments\/7$/)).toHaveLength(1)
    const body = commentBody()
    expect(body).toContain('`ccccccc` Fix ccccccc')
    expect(body).not.toContain('(by ')
    expect(body).toContain('git commit --amend -s')
    expect(body).toContain('git rebase --signoff')
    expect(body).toContain('[contributing guide](https://github.com/Codertocat/Hello-World/blob/master/docs/contributing.md)')
  })

  it('reopened with the no label already present: a failure status and the comment, without repeating a label write', async () => {
    serve({ commits: [unsigned('ddddddd4')], labels: [no] })
    config()

    const result = await run('reopened')

    expect(result.status, result.stdout).toBe(0)
    expect(statusBody()).toMatchObject({ state: 'failure' })
    expect(gh.requestsMatching('POST', /\/issues\/1\/labels$/)).toEqual([])
    expect(gh.requestsMatching('DELETE', /\/issues\/1\/labels/)).toEqual([])
    expect(commentBody()).toContain('`ddddddd` Fix ddddddd4 (by alice)')
  })

  it('reports an error instead of success when the commit list may be cut short', async () => {
    serve({ commits: Array.from({ length: 250 }, (_, i) => signed(`sha-${i}`)) })
    config()

    const result = await run('synchronize')

    expect(result.status, result.stdout).toBe(0)
    expect(statusBody()).toMatchObject({ state: 'error', description: 'Too many commits: cannot check 250 or more' })
    expect(gh.requestsMatching('POST', /\/issues\/1\/labels$/)).toEqual([])
    expect(gh.requestsMatching('POST', /\/issues\/1\/comments$/)).toEqual([])
  })

  it('does not check the commits of a trusted app', async () => {
    serve({ commits: [unsigned('eeeeeee5', { login: 'dependabot[bot]' })] })
    config('dco:\n  trusted_apps: [dependabot]\n')

    const result = await run('synchronize')

    expect(result.status, result.stdout).toBe(0)
    expect(statusBody()).toMatchObject({ state: 'success' })
    expect(gh.requestsMatching('GET', /\/orgs\/|\/collaborators\//)).toEqual([])
  })

  it('does not check the commits of an organization member when asked', async () => {
    serve({ commits: [unsigned('fffffff6')], member: 204 })
    config('dco:\n  skip_dco_check_for_members: true\n')

    const result = await run('synchronize')

    expect(result.status, result.stdout).toBe(0)
    expect(statusBody()).toMatchObject({ state: 'success' })
    expect(gh.requestsMatching('GET', /\/orgs\/Codertocat\/members\/alice/)).toHaveLength(1)
  })

  it('does not check the commits of a collaborator when asked', async () => {
    serve({ commits: [unsigned('fffffff6')], collaborator: 204 })
    config('dco:\n  skip_dco_check_for_collaborators: true\n')

    const result = await run('synchronize')

    expect(result.status, result.stdout).toBe(0)
    expect(statusBody()).toMatchObject({ state: 'success' })
  })

  it('reads the pull request head when the payload carries none', async () => {
    serve()
    config()
    const { head: _head, ...pull } = pullReqOpenedEvent.pull_request

    const result = await runBundle({
      eventName: 'pull_request',
      payload: { ...pullReqOpenedEvent, action: 'synchronize', pull_request: pull },
      inputs: token,
      apiUrl: gh.url,
    })

    expect(result.status, result.stdout).toBe(0)
    expect(gh.requestsMatching('POST', /\/statuses\/headsha$/)).toHaveLength(1)
  })

  it('skips an activity type that pushes no commits', async () => {
    serve()

    const result = await run('labeled')

    expect(result.status, result.stdout).toBe(0)
    expect(gh.requestsMatching('POST', /\/statuses\//)).toEqual([])
    expect(gh.requestsMatching('GET', /\/pulls\/1\/commits/)).toEqual([])
  })

  it('does nothing without a dco section', async () => {
    serve()
    config('labels:\n  kind: [bug]\n')

    const result = await run('synchronize')

    expect(result.status, result.stdout).toBe(0)
    expect(gh.requestsMatching('POST', /\/statuses\//)).toEqual([])
    expect(gh.requestsMatching('GET', /\/pulls\/1\/commits/)).toEqual([])
    expect(gh.requestsMatching('POST', /\/issues\/1\/comments$/)).toEqual([])
  })

  it('fails the run naming the permission when the status write is refused', async () => {
    serve({ status: 403 })
    config()

    const result = await run('synchronize')

    expect(result.status, result.stdout).toBe(1)
    expect(result.errors.join('\n')).toContain('grant `statuses: write`')
  })

  it('fails the run on any other status failure', async () => {
    serve({ status: 500 })
    config()

    const result = await run('synchronize')

    expect(result.status, result.stdout).toBe(1)
    expect(result.errors.join('\n')).toContain('could not set the dco status')
  })

  it('fails the run when the commits cannot be listed', async () => {
    // registered before serve(), whose own route would otherwise win
    gh.route('GET', `${repo}/pulls/1/commits`, { status: 500, body: { message: 'boom' } })
    serve()
    config()

    const result = await run('synchronize')

    expect(result.status, result.stdout).toBe(1)
    expect(result.errors.join('\n')).toContain('could not list the commits of #1')
  })

  it('fails the run when the labels cannot be read', async () => {
    serve({ labelsStatus: 500 })
    config()

    const result = await run('synchronize')

    expect(result.status, result.stdout).toBe(1)
    expect(result.errors.join('\n')).toContain('could not read the labels of #1')
  })

  it('fails the run when the comment thread cannot be read', async () => {
    serve({ commentsStatus: 500, commits: [unsigned('bbbbbbb2')] })
    config()

    const result = await run('synchronize')

    expect(result.status, result.stdout).toBe(1)
    expect(result.errors.join('\n')).toContain('could not read the comments of #1')
  })

  it('fails the run when an old failure comment cannot be removed', async () => {
    serve({
      deleteCommentStatus: 500,
      commits: [unsigned('bbbbbbb2')],
      comments: [{ id: 7, body: '<!-- prow-github-actions/dco -->', user: { login: 'github-actions[bot]', type: 'Bot' } }],
    })
    config()

    const result = await run('synchronize')

    expect(result.status, result.stdout).toBe(1)
    expect(result.errors.join('\n')).toContain('could not remove the failure comment of #1')
  })

  it('fails the run when the repository lacks the dco labels', async () => {
    serve({ repoLabels: [] })
    config()

    const result = await run('synchronize')

    expect(result.status, result.stdout).toBe(1)
    expect(result.errors.join('\n')).toContain('cannot be applied because the repository doesn\'t have them')
  })

  it('/check-dco re-reads the commits of the pull request', async () => {
    serve()
    config()

    const result = await runBundle({
      eventName: 'issue_comment',
      payload: prComment('/check-dco'),
      inputs: { ...token, 'prow-commands': '/check-dco' },
      apiUrl: gh.url,
    })

    expect(result.status, result.stdout).toBe(0)
    expect(gh.requestsMatching('GET', /\/pulls\/1\/commits/)).toHaveLength(1)
    expect(gh.requestsMatching('POST', /\/statuses\/headsha$/)[0].body).toMatchObject({ state: 'success', context: 'dco' })
  })

  it('/check-dco on an issue does nothing', async () => {
    config()

    const result = await runBundle({
      eventName: 'issue_comment',
      payload: comment('/check-dco'),
      inputs: { ...token, 'prow-commands': '/check-dco' },
      apiUrl: gh.url,
    })

    expect(result.status, result.stdout).toBe(0)
    expect(gh.requestsMatching('GET', /\/pulls\/1\/commits/)).toEqual([])
    expect(gh.requestsMatching('POST', /\/statuses\//)).toEqual([])
  })

  it('fails the run when the label write is refused after the status', async () => {
    // registered before serve(), whose own route would otherwise win
    gh.route('POST', `${repo}/issues/1/labels`, { status: 403, body: { message: 'boom' } })
    serve()
    config()

    const result = await run('synchronize')

    expect(result.status, result.stdout).toBe(1)
    expect(result.errors.join('\n')).toContain('could not add labels')
    expect(statusBody()).toMatchObject({ state: 'success' })
  })
})
