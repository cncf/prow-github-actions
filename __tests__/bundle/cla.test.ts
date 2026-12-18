import type { AddressInfo } from 'node:net'
import type { FakeGithub, FakeResponse, RecordedRequest } from './fakeGithub'
import { Buffer } from 'node:buffer'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import https from 'node:https'
import os from 'node:os'
import path from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import issueCommentEvent from '../fixtures/issues/issueCommentEvent.json'
import labelFileContents from '../fixtures/labels/labelFileContentsResp.json'
import pullReqOpenedEvent from '../fixtures/pullReq/pullReqOpenedEvent.json'
import { start } from './fakeGithub'
import { comment, helpersFor, prComment, repo, repoLabels, token } from './helpers'
import { runBundle } from './runBundle'

vi.setConfig({ testTimeout: 30_000 })

// src/plugins/cla.ts and the cla section of src/utils/config.ts, driven through dist/index.js: the check on
// pull_request events, /check-cla, signing by comment, the configuration's validation and label-sync's CLA labels

const signPhrase = 'I have read the CLA Document and I hereby sign the CLA'
const source = 'Codertocat/cla:cla/signatures.json'
const signaturesPath = /^\/repos\/Codertocat\/cla\/contents\/cla%2Fsignatures\.json(?:\?|$)/
const headSha = pullReqOpenedEvent.pull_request.head.sha
// the commenter of issueCommentEvent.json
const signer = { login: issueCommentEvent.comment.user.login, id: issueCommentEvent.comment.user.id, type: 'User' }
const signerCommit = { sha: 'c0ffee1234567', author: signer }
// by octocat, who signed in claAssistantFile
const signedCommit = { sha: 'b0ffee1234567', author: { login: 'octocat', id: 583231, type: 'User' } }

interface Commit {
  sha: string
  author: { login?: string, id?: number, type?: string } | null
  commit?: { author: { email?: string } | null }
}

function user(login: string, id?: number, type = 'User') {
  return { login, ...(id === undefined ? {} : { id }), type }
}

function yamlFile(text: string) {
  const file = structuredClone(labelFileContents)
  file.content = Buffer.from(text).toString('base64')
  return file
}

function signaturesFile(text: string, sha = 'blob-1') {
  return { type: 'file', encoding: 'base64', content: Buffer.from(text).toString('base64'), sha }
}

const claAssistantFile = `${JSON.stringify({
  signedContributors: [
    { name: 'octocat', id: 583231, comment_id: -1, body: 'Pre-approved: org member', created_at: '2026-02-19' },
    { name: 'hubot' },
    { login: 'Mona', id: 0 },
  ],
}, null, 2)}\n`

function decoded(request: RecordedRequest): string {
  return Buffer.from((request.body as { content: string }).content, 'base64').toString()
}

describe('dist/index.js CLA', () => {
  let gh: FakeGithub
  const { routeOwners } = helpersFor(() => gh)

  beforeAll(async () => {
    gh = await start()
  })
  afterEach(() => gh.reset())
  afterAll(() => gh.close())

  interface Serve {
    config?: string
    signatures?: FakeResponse | FakeResponse[]
    commits?: Commit[]
    labels?: string[]
    comments?: unknown[]
    owners?: Record<string, string>
  }

  // the organization configuration, the signatures file and every endpoint the check reads or writes on pull request #1
  function serve(options: Serve = {}) {
    gh.route('GET', '/repos/Codertocat/.project/contents/prow.yaml', {
      status: 200,
      body: yamlFile(options.config ?? `cla:\n  signatures: ${source}\n`),
    })
    const signatures = options.signatures ?? { status: 200, body: signaturesFile(claAssistantFile) }
    gh.routeSequence('GET', signaturesPath, Array.isArray(signatures) ? signatures : [signatures])
    gh.route('GET', `${repo}/pulls/1/commits`, { status: 200, body: options.commits ?? [signerCommit] })
    gh.route('GET', `${repo}/issues/1`, { status: 200, body: { number: 1, labels: (options.labels ?? []).map(name => ({ name })) } })
    gh.route('GET', `${repo}/labels`, repoLabels('cla: yes', 'cla: no', 'cncf-cla: yes', 'cncf-cla: no'))
    gh.route('POST', `${repo}/issues/1/labels`, { status: 200, body: [] })
    gh.route('DELETE', /^\/repos\/Codertocat\/Hello-World\/issues\/1\/labels\//, { status: 200, body: [] })
    gh.route('POST', /^\/repos\/Codertocat\/Hello-World\/statuses\//, { status: 201, body: {} })
    gh.route('GET', `${repo}/issues/1/comments`, { status: 200, body: options.comments ?? [] })
    gh.route('POST', `${repo}/issues/1/comments`, { status: 201, body: {} })
    // the other pull_request handlers and tide read the pull request and probe its base for OWNERS
    routeOwners(options.owners ?? {}, ['x.go'])
  }

  function opened(payload: Record<string, unknown> = pullReqOpenedEvent, commands = '/check-cla') {
    return runBundle({ eventName: 'pull_request', payload, inputs: { ...token, 'prow-commands': commands }, apiUrl: gh.url })
  }

  function commented(payload: Record<string, unknown>, commands = '/check-cla') {
    return runBundle({ eventName: 'issue_comment', payload, inputs: { ...token, 'prow-commands': commands }, apiUrl: gh.url })
  }

  const statuses = () => gh.requestsMatching('POST', /\/statuses\//).map(r => ({ sha: r.path.split('/').pop(), ...(r.body as object) }))
  const posted = () => gh.requestsMatching('POST', /\/issues\/1\/comments$/).map(r => (r.body as { body: string }).body)
  const added = () => gh.requestsMatching('POST', /\/issues\/1\/labels$/).map(r => (r.body as { labels: string[] }).labels)
  const removed = () => gh.requestsMatching('DELETE', /\/issues\/1\/labels\//).map(r => decodeURIComponent(r.path.split('/').pop()!))
  const signatureReads = () => gh.requestsMatching('GET', signaturesPath)
  const signatureWrites = () => gh.requestsMatching('PUT', signaturesPath)

  describe('the check on pull_request', () => {
    it('labels a PR whose authors have not all signed `cla: no`, fails prow/cla and explains every reason once', async () => {
      serve({
        config: [
          'cla:',
          `  signatures: ${source}@main`,
          '  document: https://example.com/cla',
          '  ignore: [Renovate]',
          '  domains: [\'@Example.com\', \'*.corp.example\', example.com]',
          '  allow_bots: true',
          '  instructions: Ask in the CLA channel.',
          '',
        ].join('\n'),
        labels: ['cla: yes'],
        commits: [
          // signed: by id under a new login, by a login-only entry, by an entry whose id is not usable
          { sha: 'a000001', author: user('octocat-renamed', 583231) },
          { sha: 'a000002', author: user('HUBOT', 9) },
          { sha: 'a000003', author: { login: 'mona' } },
          // exempt: ignored, a GitHub App, an email at a corporate domain or a subdomain of one
          { sha: 'a000004', author: user('renovate', 5) },
          { sha: 'a000005', author: user('dependabot[bot]', 6, 'Bot') },
          { sha: 'a000006', author: user('emp', 7), commit: { author: { email: 'emp@Example.COM' } } },
          { sha: 'a000007', author: user('sub', 8), commit: { author: { email: 'sub@eng.corp.example' } } },
          // not signed: an email elsewhere, no email, an address without a domain, a repeated author
          { sha: 'a000008', author: user('zed', 10), commit: { author: { email: 'zed@elsewhere.org' } } },
          { sha: 'a000009', author: user('amy', 11), commit: { author: null } },
          { sha: 'a000010', author: user('noat', 12), commit: { author: { email: 'no-domain' } } },
          { sha: 'a000011', author: user('zed', 10) },
          // unlinked: no account, or an account the API names no login for
          { sha: '1234567890abc', author: null },
          { sha: 'abcdef0123456', author: {} },
        ],
      })

      const result = await opened()

      expect(result.status, result.stdout).toBe(0)
      expect(result.errors).toEqual([])
      expect(result.stdout).toContain('cla: #1 not signed (not signed: amy, noat, zed; 2 commit(s) by an unlinked email)')
      expect(removed()).toEqual(['cla: yes'])
      expect(added()).toEqual([['cla: no']])
      expect(statuses()).toEqual([{ sha: headSha, context: 'prow/cla', state: 'failure', description: 'not signed: amy, noat, zed; 2 commit(s) by an unlinked email' }])
      expect(posted()).toHaveLength(1)
      const body = posted()[0]
      expect(body).toContain('[Contributor License Agreement (CLA)](https://example.com/cla)')
      expect(body).toContain('- No signature found for: @amy, @noat, @zed')
      expect(body).toContain(`comments on this pull request with exactly:\n\n\`\`\`\n${signPhrase}\n\`\`\``)
      expect(body).toContain('cannot be checked: 1234567, abcdef0.')
      expect(body).toContain('\n\nAsk in the CLA channel.\n')
      expect(body).toContain('<!-- prow-github-actions/cla: amy,noat,zed,1234567,abcdef0 -->')
      // the @main ref reaches the read
      expect(signatureReads().map(r => r.path)).toEqual(['/repos/Codertocat/cla/contents/cla%2Fsignatures.json?ref=main'])
    })

    it('labels a PR whose authors have all signed `<prefix>: yes`, drops `<prefix>: no` and passes prow/cla, from a YAML list', async () => {
      serve({
        config: `cla:\n  signatures: ${source}\n  label_prefix: ' cncf-cla '\n`,
        signatures: { status: 200, body: signaturesFile('- Octocat\n- login: hubot\n') },
        labels: ['cncf-cla: no'],
        commits: [{ sha: 'b000001', author: user('octocat', 1) }, { sha: 'b000002', author: user('hubot', 2) }],
      })

      const result = await opened()

      expect(result.status, result.stdout).toBe(0)
      expect(result.errors).toEqual([])
      expect(removed()).toEqual(['cncf-cla: no'])
      expect(added()).toEqual([['cncf-cla: yes']])
      expect(statuses()).toEqual([{ sha: headSha, context: 'prow/cla', state: 'success', description: 'every commit author has signed the CLA' }])
      expect(posted()).toEqual([])
    })

    it('leaves a label that is already right alone', async () => {
      serve({ labels: ['CLA: yes'], commits: [signedCommit] })

      const result = await opened()

      expect(result.status, result.stdout).toBe(0)
      expect(removed()).toEqual([])
      expect(added()).toEqual([])
      expect(statuses()).toEqual([expect.objectContaining({ state: 'success' })])
    })

    it('fails a PR with as many commits as the API lists, without a document link or instructions', async () => {
      serve({ commits: Array.from({ length: 250 }, (_, i) => ({ sha: `c${String(i).padStart(6, '0')}`, author: user('octocat', 583231) })) })

      const result = await opened()

      expect(result.status, result.stdout).toBe(0)
      expect(statuses()).toEqual([expect.objectContaining({ state: 'failure', description: 'more than 249 commits' })])
      const body = posted()[0]
      expect(body).toContain('signed the Contributor License Agreement (CLA).')
      expect(body).toContain('The pull request has 250 or more commits')
      expect(body).not.toContain('No signature found')
      expect(body).toContain('<!-- prow-github-actions/cla: truncated -->')
    })

    it('holds a GitHub App to the check when allow_bots is false, and appends no blank instructions', async () => {
      serve({
        config: `cla:\n  signatures: ${source}\n  allow_bots: false\n  instructions: '  '\n`,
        commits: [{ sha: 'd000001', author: user('helper[bot]', 99, 'Bot') }],
      })

      const result = await opened()

      expect(result.status, result.stdout).toBe(0)
      const body = posted()[0]
      expect(body).toContain('- No signature found for: @helper[bot]')
      expect(body).toContain('\n\nSigning re-checks the pull request; after any other fix, comment `/check-cla` to check again.')
    })

    it('reads nothing for the check while /check-cla is not in prow-commands', async () => {
      serve()

      const result = await opened(pullReqOpenedEvent, '/lgtm')

      expect(result.status, result.stdout).toBe(0)
      expect(result.stdout).toContain('::debug::cla: /check-cla is not in prow-commands')
      expect(signatureReads()).toEqual([])
      expect(statuses()).toEqual([])
    })

    it.each([
      ['a closed PR', { ...pullReqOpenedEvent, action: 'closed' }],
      ['a payload without an action', { ...pullReqOpenedEvent, action: undefined }],
      ['a payload without a pull request', { ...pullReqOpenedEvent, pull_request: undefined }],
    ])('skips %s', async (_name, payload) => {
      serve()

      const result = await opened(payload as Record<string, unknown>)

      expect(result.stdout).toContain('::debug::cla: skipping')
      expect(signatureReads()).toEqual([])
      expect(statuses()).toEqual([])
    })

    it.each([
      ['an empty file', '', `${source}: expected a list of signers, or a mapping with a signedContributors list`],
      ['malformed JSON', '{ "signedContributors": [', `${source}: could not parse the signatures: `],
      ['a mapping without signedContributors', '{ "signers": [] }', `${source}: expected a list of signers, or a mapping with a signedContributors list`],
      ['an empty login', '["octocat", ""]', `${source}: signer 2 has neither a login nor a numeric id`],
      ['an entry with neither', '[{ "comment_id": 1 }]', `${source}: signer 1 has neither a login nor a numeric id`],
      ['a number', '[3]', `${source}: signer 1 has neither a login nor a numeric id`],
    ])('fails the run on signatures with %s, writing nothing', async (_name, text, message) => {
      serve({ signatures: { status: 200, body: signaturesFile(text) } })

      const result = await opened()

      expect(result.status, result.stdout).toBe(1)
      expect(result.errors.join('\n')).toContain(message)
      expect(statuses()).toEqual([])
      expect(added()).toEqual([])
    })

    it.each([
      ['missing', { status: 404, body: { message: 'Not Found' } }, `could not load cla signatures from ${source}: not found`],
      ['unreadable', { status: 500, body: { message: 'boom' } }, `could not load cla signatures from ${source}: HttpError: boom`],
    ])('fails the run when the signatures file is %s', async (_name, response, message) => {
      serve({ signatures: response })

      const result = await opened()

      expect(result.status, result.stdout).toBe(1)
      expect(result.errors.join('\n')).toContain(message)
      expect(statuses()).toEqual([])
    })
  })

  describe('cla.exempt_label', () => {
    const config = `cla:\n  signatures: ${source}\n  exempt_label: upstream\n`
    const owners = { OWNERS: 'approvers:\n- alice\n' }
    const unsigned = [{ sha: 'd000001', author: user('upstream-dev', 4242) }]
    // with an OWNERS file the approve plugin posts its notifier and blunderbuss requests reviewers too
    const addedBy = (login: string) => {
      gh.route('GET', `${repo}/issues/1/events`, {
        status: 200,
        body: [{ event: 'labeled', actor: { login }, label: { name: 'upstream' } }],
      })
      gh.route('POST', `${repo}/pulls/1/requested_reviewers`, { status: 201, body: {} })
    }
    const claComments = () => posted().filter(body => body.includes('prow-github-actions/cla'))

    it('passes a PR an OWNERS approver labeled, without reading the signatures or mentioning anyone', async () => {
      serve({ config, owners, labels: ['upstream'], commits: unsigned })
      addedBy('alice')

      const result = await opened()

      expect(result.status, result.stdout).toBe(0)
      expect(statuses()).toEqual([expect.objectContaining({ sha: headSha, state: 'success', description: 'waived: upstream added by alice, an OWNERS member' })])
      expect(added()).toContainEqual(['cla: yes'])
      expect(claComments()).toEqual([])
      expect(signatureReads()).toEqual([])
    })

    it('checks the commits of a PR labeled by someone in no OWNERS file', async () => {
      serve({ config, owners, labels: ['upstream'], commits: unsigned })
      addedBy('mallory')

      const result = await opened()

      expect(result.status, result.stdout).toBe(0)
      expect(statuses()).toEqual([expect.objectContaining({ sha: headSha, state: 'failure', description: 'not signed: upstream-dev' })])
      expect(claComments()).toEqual([expect.stringContaining('No signature found for: @upstream-dev')])
    })
  })

  describe('/check-cla', () => {
    it('re-checks an open PR', async () => {
      serve({ commits: [signedCommit] })

      const result = await commented(prComment('/check-cla'))

      expect(result.status, result.stdout).toBe(0)
      expect(result.errors).toEqual([])
      expect(statuses()).toEqual([{ sha: 'headsha', context: 'prow/cla', state: 'success', description: 'every commit author has signed the CLA' }])
    })

    it('replies when no signatures are configured', async () => {
      serve({ config: 'cla:\n  label_prefix: cla\n' })

      const result = await commented(prComment('/check-cla'))

      expect(result.status, result.stdout).toBe(0)
      expect(result.stdout).toContain('::debug::cla: no signatures configured')
      expect(posted()).toEqual(['`/check-cla`: no CLA check is configured for this repository (`cla.signatures` in the prow configuration).'])
      expect(signatureReads()).toEqual([])
    })

    it.each([
      ['an issue', () => comment('/check-cla')],
      ['a closed PR', () => {
        const payload = prComment('/check-cla')
        return { ...payload, issue: { ...payload.issue, state: 'closed' } }
      }],
    ])('does nothing on %s', async (_name, payloadFor) => {
      serve()

      const result = await commented(payloadFor())

      expect(result.stdout).toContain('::debug::cla: /check-cla applies to open pull requests only')
      expect(signatureReads()).toEqual([])
      expect(statuses()).toEqual([])
    })
  })

  describe('signing by comment', () => {
    const signing = (author?: Partial<typeof issueCommentEvent.comment.user> | null, body = signPhrase) => {
      const payload = prComment(body)
      return { ...payload, comment: { ...payload.comment, user: author === null ? null : { ...payload.comment.user, ...author } } }
    }

    it('records the signature of a commit author in the CLA Assistant format, then re-checks the PR', async () => {
      serve({
        config: `cla:\n  signatures: ${source}@main\n`,
        commits: [signerCommit],
        signatures: { status: 200, body: signaturesFile(claAssistantFile) },
      })
      gh.route('PUT', signaturesPath, { status: 200, body: {} })

      const result = await commented(signing())

      expect(result.status, result.stdout).toBe(0)
      expect(result.errors).toEqual([])
      expect(result.stdout).toContain(`cla: recorded the signature of ${signer.login} from #1`)
      expect(signatureWrites()).toHaveLength(1)
      const write = signatureWrites()[0]
      expect(write.body).toMatchObject({ message: `@${signer.login} has signed the CLA in Codertocat/Hello-World#1`, sha: 'blob-1', branch: 'main' })
      const text = decoded(write)
      expect(text.endsWith('}\n')).toBe(true)
      expect(JSON.parse(text).signedContributors.at(-1)).toEqual({
        name: signer.login,
        id: signer.id,
        comment_id: issueCommentEvent.comment.id,
        created_at: issueCommentEvent.comment.created_at,
        repoId: issueCommentEvent.repository.id,
        pullRequestNo: 1,
      })
      // the check after signing reads the signatures just written, not the file again
      expect(signatureReads()).toHaveLength(2)
      expect(statuses()).toEqual([{ sha: 'headsha', context: 'prow/cla', state: 'success', description: 'every commit author has signed the CLA' }])
      expect(added()).toEqual([['cla: yes']])
    })

    it('appends to a top-level list without adding a final newline', async () => {
      serve({ signatures: { status: 200, body: signaturesFile('["octocat"]') } })
      gh.route('PUT', signaturesPath, { status: 200, body: {} })

      const result = await commented(signing())

      expect(result.status, result.stdout).toBe(0)
      const text = decoded(signatureWrites()[0])
      expect(text.endsWith(']')).toBe(true)
      expect(JSON.parse(text)).toEqual(['octocat', expect.objectContaining({ name: signer.login, id: signer.id })])
    })

    it('only re-checks for an author who has signed already', async () => {
      serve({ signatures: { status: 200, body: signaturesFile(JSON.stringify([{ name: 'renamed', id: signer.id }])) } })

      const result = await commented(signing())

      expect(result.status, result.stdout).toBe(0)
      expect(signatureWrites()).toEqual([])
      expect(statuses()).toEqual([expect.objectContaining({ state: 'success' })])
    })

    it('writes nothing when the signature landed between the check and the write', async () => {
      serve({
        signatures: [
          { status: 200, body: signaturesFile('[]') },
          { status: 200, body: signaturesFile(JSON.stringify([{ name: signer.login, id: signer.id }])) },
        ],
      })

      const result = await commented(signing())

      expect(result.status, result.stdout).toBe(0)
      expect(signatureWrites()).toEqual([])
      expect(statuses()).toEqual([expect.objectContaining({ state: 'success' })])
    })

    it('starts over when another signature was committed first', async () => {
      serve({
        signatures: [
          { status: 200, body: signaturesFile('[]', 'blob-1') },
          { status: 200, body: signaturesFile('[]', 'blob-1') },
          { status: 200, body: signaturesFile('["someone"]', 'blob-2') },
        ],
      })
      gh.routeSequence('PUT', signaturesPath, [{ status: 409, body: { message: 'conflict' } }, { status: 200, body: {} }])

      const result = await commented(signing())

      expect(result.status, result.stdout).toBe(0)
      expect(result.stdout).toContain(`cla: ${source} changed while signing, attempt 2`)
      expect(signatureWrites().map(r => (r.body as { sha: string }).sha)).toEqual(['blob-1', 'blob-2'])
      expect(JSON.parse(decoded(signatureWrites()[1]))).toEqual(['someone', expect.objectContaining({ id: signer.id })])
    })

    it.each([
      ['every write conflicts', { status: 409, body: { message: 'conflict' } }, 3],
      ['the write is refused', { status: 403, body: { message: 'Resource not accessible by personal access token' } }, 1],
    ])('fails the run when %s', async (_name, response, attempts) => {
      serve({ signatures: { status: 200, body: signaturesFile('[]') } })
      gh.route('PUT', signaturesPath, response)

      const result = await commented(signing())

      expect(result.status, result.stdout).toBe(1)
      expect(result.errors.join('\n')).toContain(`error handling issue comment: Error: could not record the signature in ${source}: `)
      expect(signatureWrites()).toHaveLength(attempts)
      expect(statuses()).toEqual([])
    })

    it.each([
      ['a YAML file', [signaturesFile('- octocat\n')], `${source}: signing needs a JSON signatures file: `],
      ['a file that stops being a list', [signaturesFile('[]'), signaturesFile('{ "signers": [] }')], `${source}: expected a list of signers, or a mapping with a signedContributors list`],
      ['a path that becomes a directory', [signaturesFile('[]'), [{ type: 'file', name: 'signatures.json' }]], 'cla signatures: cla/signatures.json is not a file'],
    ])('fails the run on %s, writing nothing', async (_name, bodies, message) => {
      serve({ signatures: bodies.map(body => ({ status: 200, body })) })

      const result = await commented(signing())

      expect(result.status, result.stdout).toBe(1)
      expect(result.errors.join('\n')).toContain(message)
      expect(signatureWrites()).toEqual([])
    })

    it('fails the run when the event names no repository to record', async () => {
      serve({ signatures: { status: 200, body: signaturesFile('[]') } })
      const { repository: _repository, ...payload } = signing()

      const result = await commented(payload)

      expect(result.status, result.stdout).toBe(1)
      expect(result.errors.join('\n')).toContain('cla: the comment event names no repository')
      expect(signatureWrites()).toEqual([])
    })

    it('refuses someone who authored none of the commits', async () => {
      serve({ commits: [{ sha: 'f000001', author: null }, { sha: 'f000002', author: user('someone-else', 5) }] })

      const result = await commented(signing())

      expect(result.status, result.stdout).toBe(0)
      expect(posted()).toEqual([`@${signer.login} only the authors of this pull request's commits sign the CLA here; your comment was not recorded as a signature.`])
      expect(signatureReads()).toEqual([])
      expect(statuses()).toEqual([])
    })

    it('ignores the phrase when no signatures are configured', async () => {
      serve({ config: 'cla:\n  label_prefix: cla\n' })

      const result = await commented(signing())

      expect(result.status, result.stdout).toBe(0)
      expect(signatureReads()).toEqual([])
      expect(posted()).toEqual([])
    })

    it('ignores the phrase, with a warning, when the configuration does not load', async () => {
      serve({ config: 'cla: []\n' })

      const result = await commented(signing())

      expect(result.stdout).toContain('::warning::cla: not checking the comment for a signature, the configuration could not be loaded: ')
      expect(signatureReads()).toEqual([])
      expect(signatureWrites()).toEqual([])
    })

    it.each([
      ['/check-cla is not in prow-commands', () => signing(), '/lgtm'],
      ['the comment is by a bot', () => signing({ type: 'Bot' }), '/check-cla'],
      ['the comment has no user', () => signing(null), '/check-cla'],
      ['the comment is something else', () => signing(undefined, 'looks good to me'), '/check-cla'],
      ['the comment is empty', () => signing(undefined, ''), '/check-cla'],
      ['the event carries no comment', () => {
        const { comment: _comment, ...payload } = signing()
        return payload
      }, '/check-cla'],
      ['the PR is closed', () => {
        const payload = signing()
        return { ...payload, issue: { ...payload.issue, state: 'closed' } }
      }, '/check-cla'],
    ])('ignores the comment, before any request, when %s', async (_name, payloadFor, commands) => {
      serve()

      await commented(payloadFor(), commands)

      expect(gh.requestsMatching('GET', /\/pulls\/1\/commits/)).toEqual([])
      expect(signatureReads()).toEqual([])
      expect(signatureWrites()).toEqual([])
    })
  })

  describe('the cla configuration section', () => {
    function kind(cla: string) {
      gh.route('GET', '/repos/Codertocat/.project/contents/prow.yaml', { status: 200, body: yamlFile(cla) })
      return runBundle({ eventName: 'issue_comment', payload: comment('/kind cleanup'), inputs: { ...token, 'prow-commands': '/kind' }, apiUrl: gh.url })
    }

    it.each([
      ['cla: []\n', 'cla must be a mapping'],
      ['cla:\n  signers: o/r:p\n', 'cla.signers is not a known key, expected one of signatures, label_prefix, ignore, domains, allow_bots, document, instructions'],
      ['cla:\n  signatures: 3\n', 'cla.signatures must be owner/repo:path[@ref] or an https:// url'],
      ['cla:\n  signatures: " "\n', 'cla.signatures must be owner/repo:path[@ref] or an https:// url'],
      ['cla:\n  signatures: http://example.com/s.json\n', 'cla.signatures: http:// sources are not allowed, use https://'],
      ['cla:\n  signatures: signatures.json\n', 'cla.signatures: expected owner/repo:path[@ref] or an https:// url, got \'signatures.json\''],
      ['cla:\n  label_prefix: ""\n', 'cla.label_prefix must be a non-empty string'],
      ['cla:\n  label_prefix: 1\n', 'cla.label_prefix must be a non-empty string'],
      ['cla:\n  ignore: [not a login]\n', 'cla.ignore must be a list of logins'],
      ['cla:\n  domains: example.com\n', 'cla.domains must be a list of email domains, ex: example.com or *.example.com'],
      ['cla:\n  domains: [localhost]\n', 'cla.domains must be a list of email domains'],
      ['cla:\n  allow_bots: "yes"\n', 'cla.allow_bots must be a boolean'],
      ['cla:\n  document: http://example.com/cla\n', 'cla.document must be an https:// url'],
      ['cla:\n  document: [a]\n', 'cla.document must be an https:// url'],
      ['cla:\n  instructions: [a]\n', 'cla.instructions must be a string'],
    ])('refuses %j', async (text, message) => {
      const result = await kind(text)

      expect(result.status, result.stdout).toBe(1)
      expect(result.errors.join('\n')).toContain(message)
      expect(gh.requestsMatching('POST', /./)).toEqual([])
    })
  })

  describe('label-sync', () => {
    it('creates the two CLA labels only while signatures are configured', async () => {
      gh.route('GET', '/repos/Codertocat/.project/contents/prow.yaml', { status: 200, body: yamlFile(`cla:\n  signatures: ${source}\n  label_prefix: cncf-cla\n`) })
      gh.route('GET', `${repo}/labels`, { status: 200, body: [] })
      gh.route('POST', `${repo}/labels`, { status: 201, body: {} })

      const result = await runBundle({ eventName: 'workflow_dispatch', payload: {}, inputs: { ...token, jobs: 'label-sync' }, apiUrl: gh.url })

      expect(result.status, result.stdout).toBe(0)
      expect(result.errors).toEqual([])
      const posts = gh.requestsMatching('POST', /\/labels$/).map(r => r.body as { name: string })
      expect(posts.filter(label => label.name.startsWith('cncf-cla'))).toEqual([
        expect.objectContaining({ name: 'cncf-cla: no', description: 'A commit author of the PR has not signed the CLA.' }),
        expect.objectContaining({ name: 'cncf-cla: yes', description: 'Every commit author of the PR has signed the CLA.' }),
      ])
    })
  })
})

interface SignaturesServer {
  url: string
  certPath: string
  requests: string[]
  close: () => Promise<void>
}

// a TLS server standing in for wherever an `https://` signatures source is hosted, as in httpsConfigSource.test.ts
async function startSignaturesServer(body: string): Promise<SignaturesServer> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prow-cla-tls-'))
  const keyPath = path.join(dir, 'key.pem')
  const certPath = path.join(dir, 'cert.pem')
  execFileSync('openssl', [
    'req',
    '-x509',
    '-newkey',
    'ec',
    '-pkeyopt',
    'ec_paramgen_curve:prime256v1',
    '-nodes',
    '-days',
    '1',
    '-subj',
    '/CN=localhost',
    '-addext',
    'subjectAltName=IP:127.0.0.1,DNS:localhost',
    '-keyout',
    keyPath,
    '-out',
    certPath,
  ], { stdio: 'ignore' })

  const requests: string[] = []
  const server = https.createServer({ key: fs.readFileSync(keyPath), cert: fs.readFileSync(certPath) }, (req, res) => {
    requests.push(`${req.method} ${req.url}`)
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(body)
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo

  return {
    url: `https://127.0.0.1:${port}`,
    certPath,
    requests,
    close: async () => {
      await new Promise<void>(resolve => server.close(() => resolve()))
      fs.rmSync(dir, { recursive: true, force: true })
    },
  }
}

// cla.signatures naming an `https://` url: read with fetch, and read-only, so nobody can sign
describe('dist/index.js CLA with https:// signatures', () => {
  let gh: FakeGithub
  let signatures: SignaturesServer
  const { routeOwners } = helpersFor(() => gh)

  beforeAll(async () => {
    gh = await start()
    signatures = await startSignaturesServer('["octocat"]')
  })
  afterEach(() => {
    gh.reset()
    signatures.requests.length = 0
  })
  afterAll(async () => {
    await gh.close()
    await signatures.close()
  })

  function serve(commits: Commit[]) {
    gh.route('GET', '/repos/Codertocat/.project/contents/prow.yaml', { status: 200, body: yamlFile(`cla:\n  signatures: ${signatures.url}/signatures.json\n`) })
    gh.route('GET', `${repo}/pulls/1/commits`, { status: 200, body: commits })
    gh.route('GET', `${repo}/issues/1`, { status: 200, body: { number: 1, labels: [] } })
    gh.route('GET', `${repo}/labels`, repoLabels('cla: yes', 'cla: no'))
    gh.route('POST', `${repo}/issues/1/labels`, { status: 200, body: [] })
    gh.route('POST', /^\/repos\/Codertocat\/Hello-World\/statuses\//, { status: 201, body: {} })
    gh.route('GET', `${repo}/issues/1/comments`, { status: 200, body: [] })
    gh.route('POST', `${repo}/issues/1/comments`, { status: 201, body: {} })
    routeOwners({}, ['x.go'])
  }

  const posted = () => gh.requestsMatching('POST', /\/issues\/1\/comments$/).map(r => (r.body as { body: string }).body)
  const env = () => ({ NODE_EXTRA_CA_CERTS: signatures.certPath })

  it('checks against the fetched file, and does not ask anyone to sign', async () => {
    serve([{ sha: 'g000001', author: user('octocat', 1) }, { sha: 'g000002', author: user('newbie', 2) }])

    const result = await runBundle({ eventName: 'pull_request', payload: pullReqOpenedEvent, inputs: { ...token, 'prow-commands': '/check-cla' }, apiUrl: gh.url, env: env() })

    expect(result.status, result.stdout).toBe(0)
    expect(result.errors).toEqual([])
    expect(signatures.requests).toEqual(['GET /signatures.json'])
    expect(posted()).toHaveLength(1)
    expect(posted()[0]).toContain('- No signature found for: @newbie')
    expect(posted()[0]).not.toContain(signPhrase)
  })

  it('refuses a signature, since an https:// file cannot be written', async () => {
    serve([signerCommit])

    const result = await runBundle({ eventName: 'issue_comment', payload: prComment(signPhrase), inputs: { ...token, 'prow-commands': '/check-cla' }, apiUrl: gh.url, env: env() })

    expect(result.status, result.stdout).toBe(0)
    expect(posted()).toEqual([`@${signer.login} signatures cannot be recorded here: \`cla.signatures\` is an https:// url. Ask the maintainers how to sign.`])
    expect(signatures.requests).toEqual([])
  })
})
