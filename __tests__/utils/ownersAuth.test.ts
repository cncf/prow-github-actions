import { Buffer } from 'node:buffer'
import { Octokit } from '@octokit/rest'
import { http } from 'msw'
import { setupServer } from 'msw/node'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'

import { assertAuthorizedByOwnersOrMembership } from '../../src/utils/auth'
import issueCommentEvent from '../fixtures/issues/issueCommentEvent.json'
import * as utils from '../testUtils'
import {
  baseSha,
  blobSha,
  branchHandler,
  changedFiles,
  contentsResponse,
  filesHandler,
  prCommentEvent,
  prHandlers,
  pullHandler,
  repo,
  treeHandlers,
} from './ownersFixtures'

const server = setupServer(utils.noMergeQueue)
utils.failTestOnUnhandledRequests(server)
beforeAll(() => {
  utils.setupActionsEnv()
  server.listen(utils.failOnUnhandledRequest)
})
afterEach(() => server.resetHandlers())
afterAll(() => server.close())

const octokit = new Octokit({ auth: 'some-token' })
const prContext = new utils.MockContext(prCommentEvent('/approve'))

const rootOwners = 'approvers:\n- alice\nreviewers:\n- rita\n'
const sdkOwners = 'approvers:\n- bob\nreviewers:\n- ryan\n'
const olmOwners = 'options:\n  no_parent_owners: true\napprovers:\n- carol\n'

// each call stands for its own action run, so the per-run OWNERS memos (pull request, tree listing) are cleared first
function authorize(role: 'approvers' | 'reviewers', username: string, context = prContext) {
  utils.newRun()
  return assertAuthorizedByOwnersOrMembership(octokit, context, role, username)
}

describe('assertAuthorizedByOwnersOrMembership on a pull request', () => {
  it('lets a root approver approve (parity with a single OWNERS file)', async () => {
    server.use(...prHandlers({ OWNERS: rootOwners }, ['src/file1.txt']))

    await expect(authorize('approvers', 'alice')).resolves.toBeUndefined()
  })

  it('denies a user who is in neither role of the root OWNERS', async () => {
    server.use(...prHandlers({ OWNERS: rootOwners }, ['src/file1.txt']))

    await expect(authorize('approvers', 'rita')).rejects.toThrow(
      'rita is not an approver for any changed file',
    )
    await expect(authorize('reviewers', 'nobody')).rejects.toThrow(
      'nobody is not a reviewer or approver for any changed file',
    )
  })

  it('inherits approvers from parent directories', async () => {
    const owners = { 'OWNERS': rootOwners, 'sdk/OWNERS': sdkOwners }

    server.use(...prHandlers(owners, ['sdk/x.go']))
    await expect(authorize('approvers', 'alice')).resolves.toBeUndefined()

    server.use(...prHandlers(owners, ['sdk/x.go']))
    await expect(authorize('approvers', 'bob')).resolves.toBeUndefined()
  })

  it('stops inheriting at options.no_parent_owners', async () => {
    const owners = { 'OWNERS': rootOwners, 'olm/OWNERS': olmOwners }

    server.use(...prHandlers(owners, ['olm/y.go']))
    await expect(authorize('approvers', 'alice')).rejects.toThrow(
      'alice is not an approver for any changed file',
    )

    server.use(...prHandlers(owners, ['olm/y.go']))
    await expect(authorize('approvers', 'carol')).resolves.toBeUndefined()
  })

  it('lets an approver of any changed file approve; the approve plugin decides the coverage', async () => {
    const owners = { 'OWNERS': rootOwners, 'sdk/OWNERS': sdkOwners, 'olm/OWNERS': olmOwners }
    const files = ['sdk/x.go', 'olm/y.go']

    server.use(...prHandlers(owners, files))
    await expect(authorize('approvers', 'bob')).resolves.toBeUndefined()

    server.use(...prHandlers(owners, files))
    await expect(authorize('approvers', 'carol')).resolves.toBeUndefined()

    server.use(...prHandlers(owners, files))
    await expect(authorize('approvers', 'rita')).rejects.toThrow(
      'rita is not an approver for any changed file',
    )
  })

  it('lets a reviewer of any changed file lgtm', async () => {
    const owners = { 'OWNERS': rootOwners, 'sdk/OWNERS': sdkOwners, 'olm/OWNERS': olmOwners }
    const files = ['sdk/x.go', 'olm/y.go']

    server.use(...prHandlers(owners, files))
    await expect(authorize('reviewers', 'bob')).resolves.toBeUndefined()

    server.use(...prHandlers(owners, files))
    await expect(authorize('reviewers', 'ryan')).resolves.toBeUndefined()

    server.use(...prHandlers(owners, files))
    await expect(authorize('reviewers', 'nobody')).rejects.toThrow(
      'nobody is not a reviewer or approver for any changed file',
    )
  })

  it('fails closed when a changed file has no covering OWNERS', async () => {
    server.use(...prHandlers({ 'sdk/OWNERS': sdkOwners }, ['README.md']))

    await expect(authorize('approvers', 'bob')).rejects.toThrow(
      'no OWNERS file covers README.md',
    )
  })

  it('fails closed the same way when the tree is truncated but still lists an OWNERS file elsewhere', async () => {
    const observeMember = new utils.ObserveRequest()
    server.use(
      pullHandler(),
      filesHandler(changedFiles('README.md')),
      ...treeHandlers({ 'sdk/OWNERS': sdkOwners }, { truncated: true }),
      http.get(`${repo}/contents/OWNERS`, utils.mockResponse(404)),
      http.get(`${utils.api}/orgs/Codertocat/members/bob`, utils.mockResponse(204, null, observeMember)),
      http.get(`${repo}/collaborators/bob`, utils.mockResponse(404)),
    )

    await expect(authorize('approvers', 'bob')).rejects.toThrow(
      'no OWNERS file covers README.md',
    )
    await expect(observeMember.notCalled()).resolves.toBe('not called')
  })

  it('falls back to membership when the tree has no OWNERS files', async () => {
    server.use(
      ...prHandlers({}, ['src/file1.txt']),
      http.get(`${utils.api}/orgs/Codertocat/members/alice`, utils.mockResponse(204)),
      http.get(`${repo}/collaborators/alice`, utils.mockResponse(404)),
    )
    await expect(authorize('approvers', 'alice')).resolves.toBeUndefined()

    server.use(
      ...prHandlers({}, ['src/file1.txt']),
      http.get(`${utils.api}/orgs/Codertocat/members/alice`, utils.mockResponse(404)),
      http.get(`${repo}/collaborators/alice`, utils.mockResponse(404)),
      ...utils.noOrgOrRepoConfigExcept(),
    )
    await expect(authorize('approvers', 'alice')).rejects.toThrow(
      'alice is not a org member or collaborator',
    )
  })

  it('reads OWNERS from the base branch, ignoring an OWNERS edited by the PR', async () => {
    const observeContents = new utils.ObserveRequest()
    server.use(
      http.get(`${repo}/contents/OWNERS`, utils.mockResponse(500, null, observeContents)),
      ...prHandlers({ OWNERS: rootOwners }, ['OWNERS', 'src/file1.txt']),
    )

    await expect(authorize('approvers', 'mallory')).rejects.toThrow(
      'mallory is not an approver for any changed file',
    )
    await expect(observeContents.notCalled()).resolves.toBe('not called')
  })

  it('compares logins case-insensitively', async () => {
    server.use(...prHandlers({ OWNERS: 'approvers:\n- Alice\n' }, ['src/file1.txt']))

    await expect(authorize('approvers', 'aLICE')).resolves.toBeUndefined()
  })

  it('uses the root OWNERS on an issue without touching pulls or trees', async () => {
    const issueContext = new utils.MockContext(issueCommentEvent)
    const observePull = new utils.ObserveRequest()
    const observeTree = new utils.ObserveRequest()
    server.use(
      http.get(`${repo}/contents/OWNERS`, utils.mockResponse(200, contentsResponse('OWNERS', rootOwners))),
      http.get(`${repo}/contents/OWNERS_ALIASES`, utils.mockResponse(404)),
      pullHandler(observePull),
      ...treeHandlers({ OWNERS: rootOwners }, { observeTree }),
    )

    await expect(authorize('approvers', 'alice', issueContext)).resolves.toBeUndefined()
    await expect(observePull.notCalled()).resolves.toBe('not called')
    await expect(observeTree.notCalled()).resolves.toBe('not called')
  })

  it('probes ancestor directories when the tree is truncated', async () => {
    const observeSdk = new utils.ObserveRequest()
    const observeRoot = new utils.ObserveRequest()
    const observeBlob = new utils.ObserveRequest()
    server.use(
      http.get(`${repo}/git/blobs/${blobSha('OWNERS')}`, utils.mockResponse(500, null, observeBlob)),
      http.get(`${repo}/contents/sdk%2FOWNERS`, utils.mockResponse(200, contentsResponse('sdk/OWNERS', sdkOwners), observeSdk)),
      http.get(`${repo}/contents/OWNERS`, utils.mockResponse(200, contentsResponse('OWNERS', rootOwners), observeRoot)),
      http.get(`${repo}/contents/OWNERS_ALIASES`, utils.mockResponse(404)),
      pullHandler(),
      filesHandler(changedFiles('sdk/x.go')),
      ...treeHandlers({ 'OWNERS': rootOwners, 'sdk/OWNERS': sdkOwners }, { truncated: true }),
    )

    await expect(authorize('approvers', 'bob')).resolves.toBeUndefined()
    await observeSdk.called()
    await observeRoot.called()
    expect(new URL(observeSdk.ref!.url).searchParams.get('ref')).toBe(baseSha)
    expect(new URL(observeRoot.ref!.url).searchParams.get('ref')).toBe(baseSha)
    await expect(observeBlob.notCalled()).resolves.toBe('not called')
  })

  it('treats a 404 probe as no OWNERS in that directory and fails on other errors', async () => {
    server.use(
      pullHandler(),
      filesHandler(changedFiles('sdk/x.go')),
      ...treeHandlers({}, { truncated: true }),
      http.get(`${repo}/contents/sdk%2FOWNERS`, utils.mockResponse(404)),
      http.get(`${repo}/contents/OWNERS`, utils.mockResponse(200, contentsResponse('OWNERS', rootOwners))),
      http.get(`${repo}/contents/OWNERS_ALIASES`, utils.mockResponse(404)),
    )
    await expect(authorize('approvers', 'alice')).resolves.toBeUndefined()

    server.use(
      pullHandler(),
      filesHandler(changedFiles('sdk/x.go')),
      ...treeHandlers({}, { truncated: true }),
      http.get(`${repo}/contents/sdk%2FOWNERS`, utils.mockResponse(500)),
    )
    await expect(authorize('approvers', 'alice')).rejects.toThrow(
      `error loading OWNERS files at ${baseSha}`,
    )
  })

  it('falls back to membership when a truncated tree probes every ancestor and finds no OWNERS', async () => {
    const observeMember = new utils.ObserveRequest()
    server.use(
      pullHandler(),
      filesHandler(changedFiles('sdk/x.go')),
      ...treeHandlers({}, { truncated: true }),
      http.get(`${repo}/contents/sdk%2FOWNERS`, utils.mockResponse(404)),
      http.get(`${repo}/contents/OWNERS`, utils.mockResponse(404)),
      http.get(`${utils.api}/orgs/Codertocat/members/alice`, utils.mockResponse(204, null, observeMember)),
      http.get(`${repo}/collaborators/alice`, utils.mockResponse(404)),
    )

    // not "no OWNERS file covers sdk/x.go": a probe that found nothing means the branch has no OWNERS files
    await expect(authorize('approvers', 'alice')).resolves.toBeUndefined()
    await observeMember.called()
  })

  it('ignores a directory named OWNERS in the tree listing and never fetches it as a blob', async () => {
    const observeBlob = new utils.ObserveRequest()
    const observeMember = new utils.ObserveRequest()
    server.use(
      pullHandler(),
      filesHandler(changedFiles('src/file1.txt')),
      branchHandler(),
      http.get(`${repo}/git/trees/${baseSha}`, utils.mockResponse(200, {
        sha: baseSha,
        truncated: false,
        tree: [
          { path: 'OWNERS', mode: '040000', type: 'tree', sha: 'dir-OWNERS' },
          { path: 'OWNERS/README.md', mode: '100644', type: 'blob', sha: 'blob-readme' },
        ],
      })),
      http.get(`${repo}/git/blobs/dir-OWNERS`, utils.mockResponse(500, null, observeBlob)),
      http.get(`${utils.api}/orgs/Codertocat/members/alice`, utils.mockResponse(204, null, observeMember)),
      http.get(`${repo}/collaborators/alice`, utils.mockResponse(404)),
    )

    await expect(authorize('approvers', 'alice')).resolves.toBeUndefined()
    await observeMember.called()
    await expect(observeBlob.notCalled()).resolves.toBe('not called')
  })

  it('rejects an OWNERS blob that comes back without an encoding', async () => {
    server.use(
      pullHandler(),
      filesHandler(changedFiles('src/file1.txt')),
      branchHandler(),
      http.get(`${repo}/git/trees/${baseSha}`, utils.mockResponse(200, {
        sha: baseSha,
        truncated: false,
        tree: [{ path: 'OWNERS', mode: '100644', type: 'blob', sha: blobSha('OWNERS') }],
      })),
      http.get(`${repo}/git/blobs/${blobSha('OWNERS')}`, utils.mockResponse(200, {
        sha: blobSha('OWNERS'),
        content: Buffer.from(rootOwners).toString('base64'),
      })),
    )

    await expect(authorize('approvers', 'alice')).rejects.toThrow(
      `error loading OWNERS files at ${baseSha}: Error: invalid OWNERS file returned from GitHub API for OWNERS`,
    )
  })

  it('rejects a malformed role', async () => {
    server.use(...prHandlers({ 'OWNERS': rootOwners, 'sdk/OWNERS': 'approvers: alice\n' }, ['sdk/x.go']))

    await expect(authorize('approvers', 'alice')).rejects.toThrow(
      'OWNERS at sdk/OWNERS: approvers must be a list of GitHub usernames',
    )
  })

  it('counts both sides of a rename as changed files', async () => {
    const owners = { 'old/OWNERS': 'approvers:\n- olga\n', 'new/OWNERS': 'approvers:\n- nina\n' }
    const rename = { filename: 'new/a.go', previous_filename: 'old/a.go', status: 'renamed' }

    // the approver of the old path alone may /approve; covering both sides is the approve plugin's job
    server.use(...prHandlers(owners, [rename]))
    await expect(authorize('approvers', 'olga')).resolves.toBeUndefined()

    server.use(...prHandlers({ 'new/OWNERS': 'approvers:\n- nina\n' }, [rename]))
    await expect(authorize('approvers', 'nina')).rejects.toThrow(
      'no OWNERS file covers old/a.go',
    )
  })

  it('pages through the changed files', async () => {
    const pages: Record<string, string[]> = {
      1: ['sdk/x.go'],
      2: ['olm/y.go'],
    }
    const seen: string[] = []
    server.use(
      pullHandler(),
      http.get(`${repo}/pulls/1/files`, ({ request }) => {
        const url = new URL(request.url)
        const page = url.searchParams.get('page') ?? '1'
        seen.push(`page=${page}&per_page=${url.searchParams.get('per_page')}`)
        const headers: Record<string, string> = { 'Content-Type': 'application/json' }
        if (page === '1') {
          url.searchParams.set('page', '2')
          headers.Link = `<${url}>; rel="next"`
        }
        return new Response(JSON.stringify(changedFiles(...pages[page])), { status: 200, headers })
      }),
      ...treeHandlers({ 'sdk/OWNERS': sdkOwners, 'olm/OWNERS': olmOwners }),
    )

    // carol only appears on the second page's directory
    await expect(authorize('approvers', 'carol')).resolves.toBeUndefined()
    expect(seen).toEqual(['page=1&per_page=100', 'page=2&per_page=100'])
  })

  it('fails when the tree cannot be fetched', async () => {
    server.use(
      pullHandler(),
      filesHandler(changedFiles('src/file1.txt')),
      branchHandler(),
      http.get(`${repo}/git/trees/${baseSha}`, utils.mockResponse(500)),
    )

    await expect(authorize('approvers', 'alice')).rejects.toThrow(
      `error loading OWNERS files at ${baseSha}`,
    )
  })

  it('fails when a blob cannot be fetched or is not a file', async () => {
    server.use(
      http.get(`${repo}/git/blobs/${blobSha('OWNERS')}`, utils.mockResponse(500)),
      ...prHandlers({ OWNERS: rootOwners }, ['src/file1.txt']),
    )
    await expect(authorize('approvers', 'alice')).rejects.toThrow(
      `error loading OWNERS files at ${baseSha}`,
    )

    server.use(
      http.get(`${repo}/git/blobs/${blobSha('OWNERS')}`, utils.mockResponse(200, { sha: 'x' })),
      ...prHandlers({ OWNERS: rootOwners }, ['src/file1.txt']),
    )
    await expect(authorize('approvers', 'alice')).rejects.toThrow(
      'invalid OWNERS file returned from GitHub API for OWNERS',
    )
  })

  it('treats a 0-byte OWNERS file as listing nobody', async () => {
    server.use(...prHandlers({ OWNERS: '' }, ['src/file1.txt']))
    await expect(authorize('approvers', 'alice')).rejects.toThrow(
      'alice is not an approver for any changed file',
    )
  })

  it('requests the tree recursively and only fetches OWNERS blobs in ancestor directories', async () => {
    const observeTree = new utils.ObserveRequest()
    const observeDocsBlob = new utils.ObserveRequest()
    server.use(
      http.get(`${repo}/git/blobs/${blobSha('docs/OWNERS')}`, utils.mockResponse(500, null, observeDocsBlob)),
      pullHandler(),
      filesHandler(changedFiles('sdk/x.go')),
      ...treeHandlers({ 'OWNERS': rootOwners, 'sdk/OWNERS': sdkOwners, 'docs/OWNERS': 'approvers:\n- doc\n' }, { observeTree }),
    )

    await expect(authorize('approvers', 'bob')).resolves.toBeUndefined()
    await observeTree.called()
    expect(new URL(observeTree.ref!.url).searchParams.get('recursive')).toBe('true')
    await expect(observeDocsBlob.notCalled()).resolves.toBe('not called')
  })

  it('expands root OWNERS_ALIASES entries on a pull request and ignores head edits', async () => {
    const observeContents = new utils.ObserveRequest()
    server.use(
      http.get(`${repo}/contents/OWNERS_ALIASES`, utils.mockResponse(500, null, observeContents)),
      ...prHandlers({
        OWNERS: 'approvers:\n- api-approvers\nreviewers:\n- api-reviewers\n',
        OWNERS_ALIASES: 'aliases:\n  api-approvers:\n    - Alice\n  api-reviewers:\n    - Rita\n',
      }, ['OWNERS_ALIASES', 'src/file1.txt']),
    )

    await expect(authorize('approvers', 'alice')).resolves.toBeUndefined()
    server.use(...prHandlers({
      OWNERS: 'approvers:\n- api-approvers\nreviewers:\n- api-reviewers\n',
      OWNERS_ALIASES: 'aliases:\n  api-approvers:\n    - Alice\n  api-reviewers:\n    - Rita\n',
    }, ['OWNERS_ALIASES', 'src/file1.txt']))
    await expect(authorize('reviewers', 'rita')).resolves.toBeUndefined()
    server.use(...prHandlers({
      OWNERS: 'approvers:\n- api-approvers\n',
      OWNERS_ALIASES: 'aliases:\n  api-approvers:\n    - Alice\n',
    }, ['OWNERS_ALIASES', 'src/file1.txt']))
    await expect(authorize('approvers', 'api-approvers')).rejects.toThrow(
      'api-approvers is not an approver for any changed file',
    )
    await expect(observeContents.notCalled()).resolves.toBe('not called')
  })

  it('falls back to membership when a repository has only OWNERS_ALIASES and no OWNERS files', async () => {
    const observeAliasBlob = new utils.ObserveRequest()
    const observeMember = new utils.ObserveRequest()
    server.use(
      http.get(`${repo}/git/blobs/${blobSha('OWNERS_ALIASES')}`, utils.mockResponse(500, null, observeAliasBlob)),
      ...prHandlers({ OWNERS_ALIASES: 'aliases:\n  maintainers:\n    - bob\n' }, ['src/file1.txt']),
      http.get(`${utils.api}/orgs/Codertocat/members/alice`, utils.mockResponse(204, null, observeMember)),
      http.get(`${repo}/collaborators/alice`, utils.mockResponse(404)),
    )

    await expect(authorize('approvers', 'alice')).resolves.toBeUndefined()
    await observeMember.called()
    await expect(observeAliasBlob.notCalled()).resolves.toBe('not called')
  })

  it('ignores a directory named OWNERS_ALIASES and never fetches it as a blob', async () => {
    const observeDirBlob = new utils.ObserveRequest()
    server.use(
      pullHandler(),
      filesHandler(changedFiles('src/file1.txt')),
      branchHandler(),
      http.get(`${repo}/git/trees/${baseSha}`, utils.mockResponse(200, {
        sha: baseSha,
        truncated: false,
        tree: [
          { path: 'OWNERS', mode: '100644', type: 'blob', sha: blobSha('OWNERS') },
          { path: 'OWNERS_ALIASES', mode: '040000', type: 'tree', sha: 'dir-aliases' },
        ],
      })),
      http.get(`${repo}/git/blobs/${blobSha('OWNERS')}`, utils.mockResponse(200, {
        sha: blobSha('OWNERS'),
        encoding: 'base64',
        content: Buffer.from(rootOwners).toString('base64'),
      })),
      http.get(`${repo}/git/blobs/dir-aliases`, utils.mockResponse(500, null, observeDirBlob)),
    )

    await expect(authorize('approvers', 'alice')).resolves.toBeUndefined()
    await expect(observeDirBlob.notCalled()).resolves.toBe('not called')
  })

  it('fails closed on a symlinked OWNERS_ALIASES without fetching its blob', async () => {
    const observeSymlinkBlob = new utils.ObserveRequest()
    server.use(
      pullHandler(),
      filesHandler(changedFiles('src/file1.txt')),
      branchHandler(),
      http.get(`${repo}/git/trees/${baseSha}`, utils.mockResponse(200, {
        sha: baseSha,
        truncated: false,
        tree: [
          { path: 'OWNERS', mode: '100644', type: 'blob', sha: blobSha('OWNERS') },
          { path: 'OWNERS_ALIASES', mode: '120000', type: 'blob', sha: 'symlink-aliases' },
        ],
      })),
      http.get(`${repo}/git/blobs/${blobSha('OWNERS')}`, utils.mockResponse(500, null, observeSymlinkBlob)),
      http.get(`${repo}/git/blobs/symlink-aliases`, utils.mockResponse(500, null, observeSymlinkBlob)),
    )

    await expect(authorize('approvers', 'alice')).rejects.toThrow(
      `error loading OWNERS files at ${baseSha}: Error: OWNERS_ALIASES: symlinks are not supported`,
    )
    await expect(observeSymlinkBlob.notCalled()).resolves.toBe('not called')
  })

  it('fails closed when OWNERS_ALIASES is malformed in the base tree', async () => {
    server.use(...prHandlers({
      OWNERS: 'approvers:\n- api-approvers\n',
      OWNERS_ALIASES: 'aliases:\n  api-approvers: alice\n',
    }, ['src/file1.txt']))

    await expect(authorize('approvers', 'alice')).rejects.toThrow(
      `error loading OWNERS files at ${baseSha}: Error: OWNERS_ALIASES: alias api-approvers must be a list of GitHub usernames or @<org>/<team-slug> groups`,
    )
  })

  it('probes OWNERS_ALIASES on a truncated tree and fails closed on non-404 errors', async () => {
    const observeAliases = new utils.ObserveRequest()
    server.use(
      pullHandler(),
      filesHandler(changedFiles('sdk/x.go')),
      ...treeHandlers({}, { truncated: true }),
      http.get(`${repo}/contents/sdk%2FOWNERS`, utils.mockResponse(200, contentsResponse('sdk/OWNERS', 'approvers:\n- sdk-team\n'))),
      http.get(`${repo}/contents/OWNERS`, utils.mockResponse(404)),
      http.get(`${repo}/contents/OWNERS_ALIASES`, utils.mockResponse(200, contentsResponse('OWNERS_ALIASES', 'aliases:\n  sdk-team:\n    - bob\n'), observeAliases)),
    )
    await expect(authorize('approvers', 'bob')).resolves.toBeUndefined()
    await observeAliases.called()
    expect(new URL(observeAliases.ref!.url).searchParams.get('ref')).toBe(baseSha)

    server.use(
      pullHandler(),
      filesHandler(changedFiles('sdk/x.go')),
      ...treeHandlers({}, { truncated: true }),
      http.get(`${repo}/contents/sdk%2FOWNERS`, utils.mockResponse(200, contentsResponse('sdk/OWNERS', 'approvers:\n- sdk-team\n'))),
      http.get(`${repo}/contents/OWNERS`, utils.mockResponse(404)),
      http.get(`${repo}/contents/OWNERS_ALIASES`, utils.mockResponse(500, { message: 'boom' })),
    )
    await expect(authorize('approvers', 'bob')).rejects.toThrow(
      `error loading OWNERS files at ${baseSha}`,
    )
  })

  it('authorizes an issue commenter through root OWNERS_ALIASES without touching pulls or trees', async () => {
    const issueContext = new utils.MockContext(issueCommentEvent)
    const observePull = new utils.ObserveRequest()
    server.use(
      http.get(`${repo}/contents/OWNERS`, utils.mockResponse(200, contentsResponse('OWNERS', 'approvers:\n- maintainers\n'))),
      http.get(`${repo}/contents/OWNERS_ALIASES`, utils.mockResponse(200, contentsResponse('OWNERS_ALIASES', 'aliases:\n  maintainers:\n    - alice\n'))),
      pullHandler(observePull),
    )

    await expect(authorize('approvers', 'alice', issueContext)).resolves.toBeUndefined()
    await expect(observePull.notCalled()).resolves.toBe('not called')
  })

  it('on an issue, a non-404 failure to read root OWNERS_ALIASES is reported without a ref', async () => {
    const issueContext = new utils.MockContext(issueCommentEvent)
    server.use(
      http.get(`${repo}/contents/OWNERS`, utils.mockResponse(200, contentsResponse('OWNERS', 'approvers:\n- maintainers\n'))),
      http.get(`${repo}/contents/OWNERS_ALIASES`, utils.mockResponse(500, { message: 'boom' })),
    )

    await expect(authorize('approvers', 'alice', issueContext)).rejects.toThrow(
      /^error loading OWNERS files: HttpError: boom/,
    )
  })
})
