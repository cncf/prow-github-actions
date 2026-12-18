import { Buffer } from 'node:buffer'

import * as core from '@actions/core'
import { http } from 'msw'
import { setupServer } from 'msw/node'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { handleIssueComment } from '../../src/issueComment/handleIssueComment'

import issueCommentEvent from '../fixtures/issues/issueCommentEvent.json'

import * as utils from '../testUtils'

const server = setupServer()
utils.failTestOnUnhandledRequests(server)
beforeAll(() =>
  server.listen(utils.failOnUnhandledRequest),
)
afterEach(() => server.resetHandlers())
afterAll(() => server.close())

describe('/reopen', () => {
  beforeEach(() => {
    utils.setupActionsEnv('/reopen')
    // the fixture's issue author and commenter are both Codertocat; authors may /reopen
    issueCommentEvent.issue.user.login = 'some-author'
  })

  it('reopens the issue with /reopen', async () => {
    issueCommentEvent.comment.body = '/reopen much better title'

    server.use(
      http.get(
        `${utils.api}/repos/Codertocat/Hello-World/collaborators/Codertocat`,
        utils.mockResponse(204),
      ),
    )

    const observeReq = new utils.ObserveRequest()
    server.use(
      http.patch(
        `${utils.api}/repos/Codertocat/Hello-World/issues/1`,
        utils.mockResponse(200, null, observeReq),
      ),
    )

    const commentContext = new utils.MockContext(issueCommentEvent)

    await handleIssueComment(commentContext)
    await observeReq.called()
    expect(await observeReq.body()).toEqual({
      state: 'open',
    })
  })

  it('fails without reopening the issue when commenter is neither a collaborator nor the author', async () => {
    issueCommentEvent.comment.body = '/reopen'

    server.use(
      http.get(
        `${utils.api}/repos/Codertocat/Hello-World/collaborators/Codertocat`,
        utils.mockResponse(404),
      ),
      ...utils.noOrgOrRepoConfigExcept(),
    )

    const observeReq = new utils.ObserveRequest()
    server.use(
      http.patch(
        `${utils.api}/repos/Codertocat/Hello-World/issues/1`,
        utils.mockResponse(200, null, observeReq),
      ),
    )

    const commentContext = new utils.MockContext(issueCommentEvent)

    const setFailed = vi.spyOn(core, 'setFailed').mockImplementation(() => {})
    await handleIssueComment(commentContext)
    await expect(observeReq.notCalled()).resolves.toBe('not called')
    expect(setFailed).toHaveBeenCalledWith(expect.stringContaining('Codertocat is not authorized to reopen this issue'))
  })

  it('lets the author reopen without checking collaborator status', async () => {
    issueCommentEvent.comment.body = '/reopen'
    issueCommentEvent.issue.user.login = issueCommentEvent.comment.user.login

    const observeAuth = new utils.ObserveRequest()
    const observeReq = new utils.ObserveRequest()
    server.use(
      http.get(
        `${utils.api}/repos/Codertocat/Hello-World/collaborators/Codertocat`,
        utils.mockResponse(404, null, observeAuth),
      ),
      http.patch(
        `${utils.api}/repos/Codertocat/Hello-World/issues/1`,
        utils.mockResponse(200, null, observeReq),
      ),
    )

    const commentContext = new utils.MockContext(issueCommentEvent)

    const setFailed = vi.spyOn(core, 'setFailed').mockImplementation(() => {})
    await handleIssueComment(commentContext)
    await observeReq.called()
    expect(await observeReq.body()).toEqual({ state: 'open' })
    await expect(observeAuth.notCalled()).resolves.toBe('not called')
    expect(setFailed).not.toHaveBeenCalled()
  })

  // the webhook schema allows `issue.user: null` (a deleted account); a collaborator's /reopen
  // on such an issue is checked as a collaborator, not failed on reading the author
  it('lets a collaborator reopen an issue whose author account is gone', async () => {
    const payload = structuredClone(issueCommentEvent)
    payload.comment.body = '/reopen'
    Object.assign(payload.issue, { user: null })

    const observeReq = new utils.ObserveRequest()
    server.use(
      http.get(
        `${utils.api}/repos/Codertocat/Hello-World/collaborators/Codertocat`,
        utils.mockResponse(204),
      ),
      http.patch(
        `${utils.api}/repos/Codertocat/Hello-World/issues/1`,
        utils.mockResponse(200, null, observeReq),
      ),
    )

    const setFailed = vi.spyOn(core, 'setFailed').mockImplementation(() => {})
    await handleIssueComment(new utils.MockContext(payload))
    await observeReq.called()
    expect(await observeReq.body()).toEqual({ state: 'open' })
    expect(setFailed).not.toHaveBeenCalled()
  })
})

describe('authorization.close for /reopen', () => {
  const repo = `${utils.api}/repos/Codertocat/Hello-World`
  let calls: string[]
  const recordCall = ({ request }: { request: Request }) => {
    calls.push(`${request.method} ${new URL(request.url).pathname}`)
  }

  beforeEach(() => {
    utils.setupActionsEnv('/reopen')
    calls = []
    server.events.on('request:start', recordCall)
  })

  // the server outlives the test; an unremoved listener would record every later request again
  afterEach(() => {
    server.events.removeListener('request:start', recordCall)
  })

  function prowYaml(text: string) {
    return [
      http.get(utils.contentsUrl('.github/prow.yaml'), utils.mockResponse(200, { type: 'file', encoding: 'base64', content: Buffer.from(text).toString('base64') })),
      ...utils.noOrgOrRepoConfigExcept('.github/prow.yaml'),
    ]
  }

  function membership(login: string, { member = false, collaborator = false } = {}) {
    return [
      http.get(`${utils.api}/orgs/Codertocat/members/${login}`, utils.mockResponse(member ? 204 : 404)),
      http.get(`${repo}/collaborators/${login}`, utils.mockResponse(collaborator ? 204 : 404)),
    ]
  }

  async function run(commenter: string, author = 'some-author') {
    const payload = structuredClone(issueCommentEvent)
    payload.comment.body = '/reopen'
    payload.comment.user.login = commenter
    payload.issue.user.login = author
    const update = new utils.ObserveRequest()
    server.use(http.patch(`${repo}/issues/1`, utils.mockResponse(200, null, update)))
    const setFailed = vi.spyOn(core, 'setFailed').mockImplementation(() => {})
    await handleIssueComment(new utils.MockContext(payload))
    return { update, setFailed }
  }

  const configRead = (call: string) => call.includes('/contents/')

  it('admits a collaborator without reading the configuration', async () => {
    server.use(...membership('carla', { collaborator: true }))

    const { update, setFailed } = await run('carla')

    expect(await update.body()).toMatchObject({ state: 'open' })
    expect(calls.filter(configRead)).toEqual([])
    expect(setFailed).not.toHaveBeenCalled()
  })

  it('admits the author under trusted without any authorization call', async () => {
    server.use(...prowYaml('authorization:\n  close: trusted\n'))

    const { update } = await run('some-author', 'some-author')

    expect(await update.body()).toMatchObject({ state: 'open' })
    expect(calls).toEqual(['PATCH /repos/Codertocat/Hello-World/issues/1'])
  })

  it('under trusted admits a users login, in any case, after the collaborator check refuses', async () => {
    server.use(...prowYaml('authorization:\n  close: trusted\n  users: [FRIEND]\n'), ...membership('friend'))

    const { update, setFailed } = await run('friend')

    expect(await update.body()).toMatchObject({ state: 'open' })
    expect(calls.filter(call => call.includes('/members/'))).toEqual([])
    expect(setFailed).not.toHaveBeenCalled()
  })

  it('under trusted admits a reviewer in the root OWNERS file', async () => {
    server.use(
      ...prowYaml('authorization:\n  close: trusted\n'),
      ...membership('rita'),
      http.get(`${repo}/contents/OWNERS`, utils.mockResponse(200, { type: 'file', encoding: 'base64', content: Buffer.from('reviewers:\n  - rita\n').toString('base64') })),
      http.get(`${repo}/contents/OWNERS_ALIASES`, utils.mockResponse(404)),
    )

    const { update } = await run('rita')

    expect(await update.body()).toMatchObject({ state: 'open' })
  })

  it('under members admits an org member', async () => {
    server.use(...prowYaml('authorization:\n  close: members\n'), ...membership('maria', { member: true }))

    const { update } = await run('maria')

    expect(await update.body()).toMatchObject({ state: 'open' })
  })

  it('under trusted refuses an outsider and fails the run', async () => {
    server.use(
      ...prowYaml('authorization:\n  close: trusted\n  users: [friend]\n'),
      ...membership('outsider'),
      http.get(`${repo}/contents/OWNERS`, utils.mockResponse(404)),
    )

    const { update, setFailed } = await run('outsider')

    await expect(update.notCalled()).resolves.toBe('not called')
    expect(setFailed).toHaveBeenCalledWith(expect.stringContaining('outsider is not authorized to reopen this issue'))
  })

  it.each([
    ['a failed read', () => [http.get(utils.contentsUrl('.github/prow.yaml'), utils.mockResponse(500, { message: 'boom' })), ...utils.noOrgOrRepoConfigExcept('.github/prow.yaml')]],
    ['malformed yaml', () => prowYaml('authorization:\n  close: everyone\n')],
  ])('refuses an outsider, with a warning, when the configuration cannot be loaded: %s', async (_, handlers) => {
    const warning = vi.spyOn(core, 'warning').mockImplementation(() => {})
    server.use(...handlers(), ...membership('outsider'))

    const { update, setFailed } = await run('outsider')

    await expect(update.notCalled()).resolves.toBe('not called')
    expect(setFailed).toHaveBeenCalledWith(expect.stringContaining('outsider is not authorized to reopen this issue'))
    expect(warning).toHaveBeenCalledWith(expect.stringContaining('authorization: could not load prow config: '))
    // the organization tier keeps probing after the repository tier failed; let it finish inside this test
    await vi.waitFor(() => expect(calls).toContain('GET /repos/Codertocat/.github/contents/prow.yaml'))
  })

  it('under anyone admits an outsider', async () => {
    server.use(...prowYaml('authorization:\n  close: anyone\n'), ...membership('outsider'))

    const { update } = await run('outsider')

    expect(await update.body()).toMatchObject({ state: 'open' })
    expect(calls.filter(call => call.includes('/members/'))).toEqual([])
  })
})
