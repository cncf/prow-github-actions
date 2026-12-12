import { Buffer } from 'node:buffer'
import * as core from '@actions/core'
import { http } from 'msw'
import { setupServer } from 'msw/node'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  checkDco,
  checkDcoOnComment,
  contributingUrl,
  dcoCommentMarker,
  dcoCommitLimit,
  dcoNoLabel,
  dcoOnPullRequest,
  dcoSettings,
  dcoStatusContext,
  dcoYesLabel,
  isSignedOff,
} from '../../src/plugins/dco'
import { mergeProwConfig, parseProwConfig } from '../../src/utils/config'
import { newOctokit } from '../../src/utils/octokit'
import labelFileContents from '../fixtures/labels/labelFileContentsResp.json'
import pullReqOpenedEvent from '../fixtures/pullReq/pullReqOpenedEvent.json'
import * as utils from '../testUtils'
import { prCommentEvent } from '../utils/ownersFixtures'

const server = setupServer()
utils.failTestOnUnhandledRequests(server)
beforeAll(() => server.listen(utils.failOnUnhandledRequest))
afterEach(() => server.resetHandlers())
afterAll(() => server.close())

const repo = `${utils.api}/repos/Codertocat/Hello-World`
const headSha = pullReqOpenedEvent.pull_request.head.sha

function prowYaml(text: string) {
  const file = structuredClone(labelFileContents)
  file.content = Buffer.from(text).toString('base64')
  return http.get(utils.contentsUrl('.github/prow.yaml'), utils.mockResponse(200, file))
}

function config(yaml: string) {
  return { ...mergeProwConfig({}, parseProwConfig('test', yaml)), sources: ['test'] }
}

const dcoConfig = config('dco: {}\n')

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

function signed(sha: string, options: CommitOptions = {}) {
  return commit(sha, `Fix the thing\n\nSigned-off-by: Alice <alice@example.com>\n`, options)
}

function unsigned(sha: string, options: CommitOptions = {}) {
  return commit(sha, 'Fix the thing\n\nNo trailer here.\n', options)
}

interface Served {
  commits?: unknown[]
  pull?: Record<string, unknown>
  labels?: string[]
  comments?: Array<{ id: number, body: string, user: { login: string, type: string } }>
  statusCode?: number
  labelsCode?: number
  commentsCode?: number
  pullCode?: number
  deleteCommentCode?: number
  membersStatus?: number
  collaboratorStatus?: number
  hasLabels?: string[]
}

function serve(options: Served = {}) {
  const observed = {
    status: new utils.ObserveRequest(),
    comment: new utils.ObserveRequest(),
    addLabel: new utils.ObserveRequest(),
    removeLabel: new utils.ObserveRequest(),
    deleteComment: new utils.ObserveRequest(),
    pull: new utils.ObserveRequest(),
  }
  const memberships: string[] = []

  server.use(
    http.get(`${repo}/pulls/1`, utils.mockResponse(options.pullCode ?? 200, options.pull ?? { head: { sha: headSha }, base: { ref: 'master' } }, observed.pull)),
    http.get(`${repo}/pulls/1/commits`, utils.mockResponse(200, options.commits ?? [signed('aaaaaaa1')])),
    http.post(`${repo}/statuses/${headSha}`, utils.mockResponse(options.statusCode ?? 201, {}, observed.status)),
    http.get(`${repo}/issues/1`, utils.mockResponse(options.labelsCode ?? 200, { number: 1, labels: (options.labels ?? []).map(name => ({ name })) })),
    http.post(`${repo}/issues/1/labels`, utils.mockResponse(200, [], observed.addLabel)),
    http.delete(`${repo}/issues/1/labels/:name`, utils.mockResponse(200, null, observed.removeLabel)),
    http.get(`${repo}/issues/1/comments`, utils.mockResponse(options.commentsCode ?? 200, options.comments ?? [])),
    http.post(`${repo}/issues/1/comments`, utils.mockResponse(201, {}, observed.comment)),
    http.delete(`${repo}/issues/comments/:id`, utils.mockResponse(options.deleteCommentCode ?? 204, null, observed.deleteComment)),
    http.get(`${utils.api}/orgs/:org/members/:login`, ({ params }) => {
      memberships.push(String(params.login))
      return new Response(null, { status: options.membersStatus ?? 204 })
    }),
    http.get(`${repo}/collaborators/:login`, () => new Response(null, { status: options.collaboratorStatus ?? 204 })),
    utils.repoHasLabels(options.hasLabels ?? [dcoYesLabel, dcoNoLabel]),
  )

  return { observed, memberships }
}

const octokit = newOctokit('some-token')
const context = new utils.MockContext(pullReqOpenedEvent)

beforeEach(() => {
  utils.setupActionsEnv()
  server.use(...utils.noOrgOrRepoConfigExcept())
})

describe('isSignedOff', () => {
  it.each([
    ['a Signed-off-by trailer', 'Fix the thing\n\nSigned-off-by: Alice <alice@example.com>', true],
    ['another case', 'Fix the thing\n\nsigned-off-by: Alice <alice@example.com>', true],
    ['no trailer', 'Fix the thing\n\nNo trailer here.', false],
    ['a trailer without an email', 'Fix the thing\n\nSigned-off-by: Alice', false],
    ['a trailer without a name', 'Fix the thing\n\nSigned-off-by: <alice@example.com>', false],
  ])('reads %s', (_, message, expected) => {
    expect(isSignedOff(message)).toBe(expected)
  })
})

describe('dcoSettings', () => {
  it('applies the defaults', () => {
    expect(dcoSettings(config(''), 'Codertocat')).toEqual({
      skip_dco_check_for_members: false,
      skip_dco_check_for_collaborators: false,
      trusted_org: 'Codertocat',
      trusted_apps: [],
      contributing_path: 'CONTRIBUTING.md',
    })
  })

  it('reads every configured field', () => {
    const settings = dcoSettings(config(`
dco:
  skip_dco_check_for_members: true
  skip_dco_check_for_collaborators: true
  trusted_org: elsewhere
  trusted_apps: [dependabot]
  contributing_path: docs/contributing.md
`), 'Codertocat')

    expect(settings).toEqual({
      skip_dco_check_for_members: true,
      skip_dco_check_for_collaborators: true,
      trusted_org: 'elsewhere',
      trusted_apps: ['dependabot'],
      contributing_path: 'docs/contributing.md',
    })
  })

  it('falls back to the owner when trusted_org is empty', () => {
    expect(dcoSettings(config('dco:\n  trusted_org: \'\'\n'), 'Codertocat').trusted_org).toBe('Codertocat')
    expect(dcoSettings(config('dco:\n  trusted_org: elsewhere\n'), 'Codertocat').trusted_org).toBe('elsewhere')
  })
})

describe('contributingUrl', () => {
  it('links the configured path on the default branch of the payload', () => {
    expect(contributingUrl(context, 'CONTRIBUTING.md')).toBe('https://github.com/Codertocat/Hello-World/blob/master/CONTRIBUTING.md')
  })

  it('falls back to HEAD without a default branch in the payload', () => {
    const payload = structuredClone(pullReqOpenedEvent)
    delete (payload as { repository?: unknown }).repository
    process.env.GITHUB_REPOSITORY = 'Codertocat/Hello-World'

    expect(contributingUrl(new utils.MockContext(payload), 'docs/contributing.md')).toBe('https://github.com/Codertocat/Hello-World/blob/HEAD/docs/contributing.md')
  })
})

describe('checkDco', () => {
  it('does nothing when the dco section is absent', async () => {
    const debug = vi.spyOn(core, 'debug')

    await expect(checkDco(octokit, context, 1, config(''))).resolves.toBeUndefined()

    expect(debug).toHaveBeenCalledWith('dco: no dco section in the configuration; skipping #1')
  })

  it('passes: a success status, the yes label and no comment', async () => {
    const { observed } = serve()

    await checkDco(octokit, context, 1, dcoConfig)

    expect(await observed.status.body()).toEqual({
      state: 'success',
      context: dcoStatusContext,
      description: 'All commits have Signed-off-by',
      target_url: 'https://github.com/Codertocat/Hello-World/blob/master/CONTRIBUTING.md',
    })
    expect(await observed.addLabel.body()).toEqual({ labels: [dcoYesLabel] })
    await expect(observed.removeLabel.notCalled()).resolves.toBe('not called')
    await expect(observed.comment.notCalled()).resolves.toBe('not called')
  })

  it('passes: a yes label already present is not written again', async () => {
    const { observed } = serve({ labels: [dcoYesLabel] })

    await checkDco(octokit, context, 1, dcoConfig)

    await expect(observed.addLabel.notCalled()).resolves.toBe('not called')
    await expect(observed.removeLabel.notCalled()).resolves.toBe('not called')
  })

  it('fails: a failure status, the no label, the yes label removed and one comment', async () => {
    const { observed } = serve({ commits: [unsigned('bbbbbbb2')], labels: [dcoYesLabel] })

    await checkDco(octokit, context, 1, dcoConfig)

    expect(await observed.status.body()).toMatchObject({ state: 'failure', context: dcoStatusContext, description: 'Commits in PR missing Signed-off-by' })
    expect(await observed.removeLabel.body()).toBeNull()
    expect(observed.removeLabel.ref?.url).toContain(encodeURIComponent(dcoYesLabel))
    expect(await observed.addLabel.body()).toEqual({ labels: [dcoNoLabel] })

    const sent = await observed.comment.ref!.clone().json() as { body: string }
    expect(sent.body).toContain('`bbbbbbb` Fix the thing (by alice)')
    expect(sent.body).toContain('git commit --amend -s')
    expect(sent.body).toContain('git rebase --signoff')
    expect(sent.body).toContain('[contributing guide](https://github.com/Codertocat/Hello-World/blob/master/CONTRIBUTING.md)')
    expect(sent.body).toContain(dcoCommentMarker)
  })

  it('fails: keeps the no label it already has', async () => {
    const { observed } = serve({ commits: [unsigned('bbbbbbb2')], labels: [dcoNoLabel] })

    await checkDco(octokit, context, 1, dcoConfig)

    await expect(observed.addLabel.notCalled()).resolves.toBe('not called')
    await expect(observed.removeLabel.notCalled()).resolves.toBe('not called')
  })

  it('replaces an earlier failure comment', async () => {
    const { observed } = serve({
      commits: [unsigned('bbbbbbb2')],
      comments: [{ id: 7, body: `old\n\n${dcoCommentMarker}`, user: { login: 'github-actions[bot]', type: 'Bot' } }],
    })

    await checkDco(octokit, context, 1, dcoConfig)

    expect(observed.deleteComment.ref?.url).toContain('/issues/comments/7')
    await expect(observed.comment.called()).resolves.toBe('called')
  })

  it('removes the failure comment once the check passes, and leaves comments it does not own', async () => {
    const { observed } = serve({
      comments: [
        { id: 8, body: `stale\n\n${dcoCommentMarker}`, user: { login: 'some-app[bot]', type: 'Bot' } },
        { id: 9, body: `a human writes ${dcoCommentMarker}`, user: { login: 'alice', type: 'User' } },
      ],
    })

    await checkDco(octokit, context, 1, dcoConfig)

    expect(observed.deleteComment.ref?.url).toContain('/issues/comments/8')
    await expect(observed.comment.notCalled()).resolves.toBe('not called')
  })

  it('skips merge commits and commits of a trusted app', async () => {
    const { observed } = serve({ commits: [unsigned('ccccccc3', { parents: 2 }), unsigned('ddddddd4', { login: 'dependabot[bot]' })] })

    await checkDco(octokit, context, 1, config('dco:\n  trusted_apps: [\'Dependabot[bot]\']\n'))

    expect(await observed.status.body()).toMatchObject({ state: 'success' })
  })

  it('leaves an untrusted app checked', async () => {
    const { observed } = serve({ commits: [unsigned('ddddddd4', { login: 'renovate[bot]' })] })

    await checkDco(octokit, context, 1, config('dco:\n  trusted_apps: [dependabot]\n'))

    expect(await observed.status.body()).toMatchObject({ state: 'failure' })
  })

  it('skips commits of organization members only when asked', async () => {
    const { observed, memberships } = serve({ commits: [unsigned('eeeeeee5')] })

    await checkDco(octokit, context, 1, config('dco:\n  skip_dco_check_for_members: true\n'))

    expect(memberships).toEqual(['alice'])
    expect(await observed.status.body()).toMatchObject({ state: 'success' })
  })

  it('fails a member commit when the membership check refuses it', async () => {
    const { observed } = serve({ commits: [unsigned('eeeeeee5')], membersStatus: 404 })

    await checkDco(octokit, context, 1, config('dco:\n  skip_dco_check_for_members: true\n  trusted_org: elsewhere\n'))

    expect(await observed.status.body()).toMatchObject({ state: 'failure' })
  })

  it('fails a member commit when the membership check errors', async () => {
    const { observed } = serve({ commits: [unsigned('eeeeeee5')], membersStatus: 500 })

    await checkDco(octokit, context, 1, config('dco:\n  skip_dco_check_for_members: true\n'))

    expect(await observed.status.body()).toMatchObject({ state: 'failure' })
  })

  it('skips commits of collaborators only when asked', async () => {
    const { observed } = serve({ commits: [unsigned('fffffff6')] })

    await checkDco(octokit, context, 1, config('dco:\n  skip_dco_check_for_collaborators: true\n'))

    expect(await observed.status.body()).toMatchObject({ state: 'success' })
  })

  it('fails a collaborator commit when the check refuses it', async () => {
    const { observed } = serve({ commits: [unsigned('fffffff6')], collaboratorStatus: 404 })

    await checkDco(octokit, context, 1, config('dco:\n  skip_dco_check_for_collaborators: true\n'))

    expect(await observed.status.body()).toMatchObject({ state: 'failure' })
  })

  it('reports an error instead of success when the commit list may be cut short', async () => {
    const commits = Array.from({ length: dcoCommitLimit }, (_, i) => signed(`sha-${i}`))
    const { observed } = serve({ commits })

    await checkDco(octokit, context, 1, dcoConfig)

    expect(await observed.status.body()).toMatchObject({ state: 'error', description: `Too many commits: cannot check ${dcoCommitLimit} or more` })
    await expect(observed.addLabel.notCalled()).resolves.toBe('not called')
    await expect(observed.comment.notCalled()).resolves.toBe('not called')
  })

  it('reads the head commit when the caller passes none', async () => {
    const { observed } = serve()

    await checkDco(octokit, context, 1, dcoConfig)

    await expect(observed.pull.called()).resolves.toBe('called')
    await expect(observed.status.called()).resolves.toBe('called')
  })

  it('uses the head commit the caller passes', async () => {
    const { observed } = serve()

    await checkDco(octokit, context, 1, dcoConfig, headSha)

    await expect(observed.pull.notCalled()).resolves.toBe('not called')
  })

  it('names a commit with no linked author', async () => {
    const { observed } = serve({ commits: [unsigned('9999999', { login: null })] })

    await checkDco(octokit, context, 1, dcoConfig)

    const sent = await observed.comment.ref!.clone().json() as { body: string }
    expect(sent.body).toContain('`9999999` Fix the thing')
    expect(sent.body).not.toContain('(by ')
  })

  it('wraps a failure to read the pull request', async () => {
    serve({ pullCode: 500 })

    await expect(checkDco(octokit, context, 1, dcoConfig)).rejects.toThrow('dco: could not read pull request #1: ')
  })

  it('wraps a failure to list the commits', async () => {
    serve()
    server.use(http.get(`${repo}/pulls/1/commits`, utils.mockResponse(500, { message: 'boom' })))

    await expect(checkDco(octokit, context, 1, dcoConfig)).rejects.toThrow('dco: could not list the commits of #1: ')
  })

  it('wraps a failure to read the labels', async () => {
    serve({ labelsCode: 500 })

    await expect(checkDco(octokit, context, 1, dcoConfig)).rejects.toThrow('dco: could not read the labels of #1: ')
  })

  it('wraps a failure to read the comments', async () => {
    serve({ commentsCode: 500, commits: [unsigned('bbbbbbb2')] })

    await expect(checkDco(octokit, context, 1, dcoConfig)).rejects.toThrow('dco: could not read the comments of #1: ')
  })

  it('wraps a failure to remove an old failure comment', async () => {
    serve({ deleteCommentCode: 500, commits: [unsigned('bbbbbbb2')], comments: [{ id: 7, body: dcoCommentMarker, user: { login: 'github-actions[bot]', type: 'Bot' } }] })

    await expect(checkDco(octokit, context, 1, dcoConfig)).rejects.toThrow('dco: could not remove the failure comment of #1: ')
  })

  it('names the permission to grant when the status write is refused', async () => {
    serve({ statusCode: 403 })

    await expect(checkDco(octokit, context, 1, dcoConfig)).rejects.toThrow('grant `statuses: write`')
  })

  it('wraps any other status failure', async () => {
    serve({ statusCode: 500 })

    await expect(checkDco(octokit, context, 1, dcoConfig)).rejects.toThrow(/^dco: could not set the dco status of ec26c3e: /)
  })

  it('refuses a label the repository lacks', async () => {
    serve({ hasLabels: [] })

    await expect(checkDco(octokit, context, 1, dcoConfig)).rejects.toThrow('cannot be applied because the repository doesn\'t have them')
  })
})

describe('dcoOnPullRequest', () => {
  it.each(['labeled', 'edited', 'closed'])('ignores the %s action', async (action) => {
    await expect(dcoOnPullRequest(new utils.MockContext({ ...pullReqOpenedEvent, action }))).resolves.toBeUndefined()
  })

  it('ignores a payload without an action', async () => {
    const payload = structuredClone(pullReqOpenedEvent) as { action?: string }
    delete payload.action

    await expect(dcoOnPullRequest(new utils.MockContext(payload as unknown as typeof pullReqOpenedEvent))).resolves.toBeUndefined()
  })

  it('checks the pull request when the dco section is configured', async () => {
    const { observed } = serve()
    server.use(prowYaml('dco: {}\n'))

    await dcoOnPullRequest(new utils.MockContext(pullReqOpenedEvent))

    expect(await observed.status.body()).toMatchObject({ state: 'success' })
  })

  it('reads the head commit when the payload carries none', async () => {
    const { observed } = serve()
    server.use(prowYaml('dco: {}\n'))
    const payload = structuredClone(pullReqOpenedEvent) as { pull_request?: { number?: number } }
    payload.pull_request = { number: 1 }

    await dcoOnPullRequest(new utils.MockContext(payload as unknown as typeof pullReqOpenedEvent))

    await expect(observed.pull.called()).resolves.toBe('called')
  })

  it('does nothing when the dco section is absent', async () => {
    const debug = vi.spyOn(core, 'debug')
    server.use(prowYaml('labels:\n  kind: [bug]\n'))

    await expect(dcoOnPullRequest(new utils.MockContext(pullReqOpenedEvent))).resolves.toBeUndefined()

    expect(debug).toHaveBeenCalledWith('dco: no dco section in the configuration; the check is off')
  })

  it('throws when the payload has no pull request', async () => {
    const payload = { action: 'opened', repository: pullReqOpenedEvent.repository }

    await expect(dcoOnPullRequest(new utils.MockContext(payload as unknown as typeof pullReqOpenedEvent))).rejects.toThrow('missing pull request')
  })
})

describe('checkDcoOnComment', () => {
  it('does nothing on an issue', async () => {
    const debug = vi.spyOn(core, 'debug')
    const context = new utils.MockContext(prCommentEvent('/check-dco') as unknown as typeof pullReqOpenedEvent)
    context.payload.issue = { ...context.payload.issue!, pull_request: undefined }

    await expect(checkDcoOnComment(context)).resolves.toBeUndefined()

    expect(debug).toHaveBeenCalledWith('dco: #1 is not a pull request')
  })

  it('throws when the payload has no issue', async () => {
    const payload = { repository: pullReqOpenedEvent.repository }

    await expect(checkDcoOnComment(new utils.MockContext(payload as unknown as typeof pullReqOpenedEvent))).rejects.toThrow('missing issue')
  })

  it('re-checks the pull request', async () => {
    const { observed } = serve()
    server.use(prowYaml('dco: {}\n'))

    await checkDcoOnComment(new utils.MockContext(prCommentEvent('/check-dco') as unknown as typeof pullReqOpenedEvent))

    await expect(observed.pull.called()).resolves.toBe('called')
    expect(await observed.status.body()).toMatchObject({ state: 'success' })
  })

  it('does nothing when the dco section is absent', async () => {
    server.use(prowYaml('labels:\n  kind: [bug]\n'))
    const debug = vi.spyOn(core, 'debug')

    await expect(checkDcoOnComment(new utils.MockContext(prCommentEvent('/check-dco') as unknown as typeof pullReqOpenedEvent))).resolves.toBeUndefined()

    expect(debug).toHaveBeenCalledWith('dco: no dco section in the configuration; the check is off')
  })
})
