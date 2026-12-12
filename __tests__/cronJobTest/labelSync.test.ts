import { Buffer } from 'node:buffer'
import * as core from '@actions/core'
import { Octokit } from '@octokit/rest'
import { http } from 'msw'
import { setupServer } from 'msw/node'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { handleCronJobs } from '../../src/cronJobs/handleCronJob'
import { labelSync } from '../../src/cronJobs/labelSync'
import * as octokitFactory from '../../src/utils/octokit'
import labelFileContents from '../fixtures/labels/labelFileContentsResp.json'
import listPullReqs from '../fixtures/pullReq/pullReqListPulls.json'
import * as utils from '../testUtils'

// the github client only ever rejects with an Error over HTTP, so the
// non-Error fallback of a refused write is only reachable through a stub
vi.mock('../../src/utils/octokit', { spy: true })

const server = setupServer(utils.noMergeQueue)
utils.failTestOnUnhandledRequests(server)
beforeAll(() =>
  server.listen(utils.failOnUnhandledRequest),
)
afterEach(() => server.resetHandlers())
afterAll(() => server.close())

const repo = `${utils.api}/repos/Codertocat/Hello-World`

interface RepoLabel {
  name: string
  color: string
  description?: string | null
}

interface Write {
  method: string
  name?: string
  body: unknown
}

const prowYaml = `
labels:
  kind:
    - name: bug
      color: d73a4a
      description: Something is not working
    - cleanup
  labels:
    - documentation
`

// everything desiredLabels yields for prowYaml, as the repository would hold it
const complete: RepoLabel[] = [
  { name: 'approved', color: '0ffa16', description: 'Indicates a PR has been approved by an approver from all required OWNERS files.' },
  { name: 'dco-signoff: no', color: 'e11d21', description: 'Indicates that at least one commit in a PR is missing a DCO sign-off.' },
  { name: 'dco-signoff: yes', color: '0e8a16', description: 'Indicates that all commits in a PR have a DCO sign-off.' },
  { name: 'do-not-merge/hold', color: 'e11d21', description: 'Indicates that a PR should not merge because someone has issued a /hold command.' },
  { name: 'documentation', color: 'aaaaaa', description: 'kept as is' },
  { name: 'good first issue', color: '7057ff', description: 'Denotes an issue ready for a new contributor, according to the "help wanted" guidelines.' },
  { name: 'help wanted', color: '006b75', description: 'Denotes an issue that needs help from a contributor. Must meet "help wanted" guidelines.' },
  { name: 'hold', color: 'e11d21', description: 'Indicates that a PR should not merge because someone has issued a /hold command.' },
  { name: 'kind/bug', color: 'd73a4a', description: 'Something is not working' },
  { name: 'kind/cleanup', color: 'bbbbbb', description: null },
  { name: 'lgtm', color: '15dd18', description: '"Looks good to me", indicates that a PR is ready to be merged.' },
  { name: 'lifecycle/frozen', color: 'd3e2f0', description: 'Indicates that an issue or PR should not be auto-closed due to staleness.' },
  { name: 'lifecycle/rotten', color: '604460', description: 'Denotes an issue or PR that has aged beyond stale and will be auto-closed.' },
  { name: 'lifecycle/stale', color: '795548', description: 'Denotes an issue or PR has remained open with no activity and has become stale.' },
  { name: 'ok-to-test', color: '15dd18', description: 'Indicates a non-member PR verified by an org member that is safe to test.' },
  { name: 'stage/alpha', color: 'cccccc' },
  { name: 'stage/beta', color: 'cccccc' },
  { name: 'stage/stable', color: 'cccccc' },
  { name: 'status/approved-for-milestone', color: 'cccccc' },
  { name: 'status/in-progress', color: 'cccccc' },
  { name: 'status/in-review', color: 'cccccc' },
]

// names compare case-insensitively so a change can re-case the label it replaces
function withChanges(...changes: RepoLabel[]): RepoLabel[] {
  return complete.map(label => changes.find(change => change.name.toLowerCase() === label.name.toLowerCase()) ?? label)
}

function dispatchContext() {
  return new utils.MockContext({ repository: { owner: { login: 'Codertocat' }, name: 'Hello-World' } })
}

function serveConfig(text = prowYaml) {
  const file = structuredClone(labelFileContents)
  file.content = Buffer.from(text).toString('base64')
  server.use(
    http.get(`${repo}/contents/.github%2Fprow.yaml`, utils.mockResponse(200, file)),
    ...utils.noOrgOrRepoConfigExcept('.github/prow.yaml'),
  )
}

function json(body: unknown, status = 200, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } })
}

function recordWrites(existing: RepoLabel[], createStatus: (name: string) => number = () => 201): Write[] {
  const writes: Write[] = []
  server.use(
    utils.repoHasLabels(existing),
    http.post(`${repo}/labels`, async ({ request }) => {
      const body = await request.json() as { name: string }
      writes.push({ method: 'POST', body })
      const status = createStatus(body.name)
      return json(status === 201 ? body : { message: 'Validation Failed' }, status)
    }),
    http.patch(`${repo}/labels/:name`, async ({ request, params }) => {
      writes.push({ method: 'PATCH', name: decodeURIComponent(params.name as string), body: await request.json() })
      return json({})
    }),
    http.delete(`${repo}/labels/:name`, ({ params }) => {
      writes.push({ method: 'DELETE', name: decodeURIComponent(params.name as string), body: undefined })
      return new Response(null, { status: 204 })
    }),
  )
  return writes
}

describe('label-sync job', () => {
  beforeEach(() => {
    utils.setupJobsEnv('label-sync')
  })

  it('creates every missing label with only the fields that are known', async () => {
    serveConfig()
    const writes = recordWrites([])
    const info = vi.spyOn(core, 'info').mockImplementation(() => {})

    const result = await labelSync(dispatchContext())

    expect(writes.every(w => w.method === 'POST')).toBe(true)
    expect(writes.map(w => (w.body as { name: string }).name)).toEqual(complete.map(l => l.name))
    expect(writes.find(w => (w.body as { name: string }).name === 'kind/bug')!.body).toEqual({
      name: 'kind/bug',
      color: 'd73a4a',
      description: 'Something is not working',
    })
    expect(writes.find(w => (w.body as { name: string }).name === 'kind/cleanup')!.body).toEqual({ name: 'kind/cleanup' })
    expect(writes.find(w => (w.body as { name: string }).name === 'lgtm')!.body).toMatchObject({ name: 'lgtm', color: '15dd18' })
    expect(result).toEqual({ created: complete.map(l => l.name), updated: [], unchanged: 0, failures: [] })
    expect(info).toHaveBeenCalledWith(
      `label-sync: created ${complete.length} [${complete.map(l => l.name).join(', ')}], updated 0 [], unchanged 0, failed 0`,
    )
  })

  it('names every updated label, comma-separated, in the summary line', async () => {
    serveConfig()
    const writes = recordWrites(withChanges(
      { name: 'kind/bug', color: 'd73a4a', description: null },
      { name: 'lgtm', color: '000000', description: complete.find(l => l.name === 'lgtm')!.description },
    ))
    const info = vi.spyOn(core, 'info').mockImplementation(() => {})

    const result = await labelSync(dispatchContext())

    expect(writes.map(w => w.name)).toEqual(['kind/bug', 'lgtm'])
    expect(result.updated).toEqual(['kind/bug', 'lgtm'])
    expect(info).toHaveBeenCalledWith(
      `label-sync: created 0 [], updated 2 [kind/bug, lgtm], unchanged ${complete.length - 2}, failed 0`,
    )
  })

  it('updates a label whose color differs and sends only that field', async () => {
    serveConfig()
    const writes = recordWrites(withChanges({ name: 'lgtm', color: '000000', description: complete.find(l => l.name === 'lgtm')!.description }))

    const result = await labelSync(dispatchContext())

    expect(writes).toEqual([{ method: 'PATCH', name: 'lgtm', body: { color: '15dd18' } }])
    expect(result.updated).toEqual(['lgtm'])
    expect(result.created).toEqual([])
    expect(result.unchanged).toBe(complete.length - 1)
  })

  it('updates a label whose description differs', async () => {
    serveConfig()
    const writes = recordWrites(withChanges({ name: 'kind/bug', color: 'd73a4a', description: null }))

    await labelSync(dispatchContext())

    expect(writes).toEqual([{ method: 'PATCH', name: 'kind/bug', body: { description: 'Something is not working' } }])
  })

  it('writes nothing when only the case of the name or color differs, or when the repo has extra metadata', async () => {
    serveConfig(`${prowYaml}    - name: Needs-Triage\n      color: ededed\n`)
    const observePatch = new utils.ObserveRequest()
    server.use(http.patch(`${repo}/labels/:name`, utils.mockResponse(200, {}, observePatch)))
    const existing = [
      ...withChanges(
        { name: 'Kind/Bug', color: 'D73A4A', description: 'Something is not working' },
        { name: 'LGTM', color: '15DD18', description: complete.find(l => l.name === 'lgtm')!.description },
        { name: 'kind/cleanup', color: 'bbbbbb', description: 'a description the config does not know' },
      ),
      // the configured name is the one carrying capitals here
      { name: 'needs-triage', color: 'ededed' },
    ]
    // the fixture really holds the re-cased entries; otherwise this test would prove nothing
    expect(existing.map(l => l.name)).toContain('Kind/Bug')
    expect(existing.map(l => l.name)).toContain('LGTM')
    const writes = recordWrites(existing)

    const result = await labelSync(dispatchContext())

    expect(writes).toEqual([])
    await expect(observePatch.notCalled()).resolves.toBe('not called')
    expect(result).toEqual({ created: [], updated: [], unchanged: complete.length + 1, failures: [] })
  })

  it('treats an empty configured description and a null repository description as in sync', async () => {
    serveConfig(`${prowYaml}    - name: triage\n      description: ""\n`)
    const writes = recordWrites([...complete, { name: 'triage', color: 'ededed', description: null }])

    const result = await labelSync(dispatchContext())

    expect(writes).toEqual([])
    expect(result).toEqual({ created: [], updated: [], unchanged: complete.length + 1, failures: [] })
  })

  it('never deletes a label the configuration does not mention', async () => {
    serveConfig()
    const observeDelete = new utils.ObserveRequest()
    server.use(http.delete(`${repo}/labels/:name`, utils.mockResponse(204, null, observeDelete)))
    const writes = recordWrites([...complete, { name: 'obsolete', color: 'ffffff' }, { name: 'kind/legacy', color: 'ffffff' }])

    await labelSync(dispatchContext())

    expect(writes.filter(w => w.method === 'DELETE')).toEqual([])
    expect(writes).toEqual([])
    await expect(observeDelete.notCalled()).resolves.toBe('not called')
  })

  it('reads every page of the repository labels', async () => {
    serveConfig()
    const writes = recordWrites([])
    const half = Math.ceil(complete.length / 2)
    const pages = new Set<string | null>()
    const perPage = new Set<string | null>()
    server.use(
      http.get(`${repo}/labels`, ({ request }) => {
        const url = new URL(request.url)
        const page = url.searchParams.get('page')
        pages.add(page)
        perPage.add(url.searchParams.get('per_page'))
        if (page === null || page === '1') {
          return json(complete.slice(0, half), 200, { Link: `<${repo}/labels?per_page=100&page=2>; rel="next"` })
        }
        return json(complete.slice(half))
      }),
    )

    const result = await labelSync(dispatchContext())

    expect([...pages]).toEqual([null, '2'])
    // the largest page the api allows, so a repository with up to 100 labels costs one request
    expect([...perPage]).toEqual(['100'])
    expect(writes).toEqual([])
    expect(result.unchanged).toBe(complete.length)
  })

  it('keeps creating after one create fails and then fails the run naming the label', async () => {
    serveConfig()
    const writes = recordWrites([], name => (name === 'kind/bug' ? 422 : 201))
    const logError = vi.spyOn(core, 'error').mockImplementation(() => {})
    const setFailed = vi.spyOn(core, 'setFailed').mockImplementation(() => {})

    await expect(handleCronJobs(dispatchContext())).resolves.toBeUndefined()

    expect(writes.map(w => (w.body as { name: string }).name)).toEqual(complete.map(l => l.name))
    expect(logError).toHaveBeenCalledWith(expect.stringContaining('kind/bug'))
    expect(setFailed).toHaveBeenCalledTimes(1)
    expect(setFailed).toHaveBeenCalledWith(expect.stringContaining('kind/bug'))
    expect(setFailed).toHaveBeenCalledWith(expect.stringContaining('1 label(s) could not be synced'))
  })

  it('names every refused label with its reason, comma-separated, when several writes fail', async () => {
    serveConfig()
    recordWrites([], name => (name === 'kind/bug' || name === 'lgtm' ? 422 : 201))
    vi.spyOn(core, 'error').mockImplementation(() => {})
    const debug = vi.spyOn(core, 'debug').mockImplementation(() => {})
    const setFailed = vi.spyOn(core, 'setFailed').mockImplementation(() => {})

    await expect(handleCronJobs(dispatchContext())).resolves.toBeUndefined()

    expect(debug).toHaveBeenCalledWith('running label-sync job')
    expect(setFailed).toHaveBeenCalledTimes(1)
    expect(setFailed).toHaveBeenCalledWith(expect.stringMatching(/2 label\(s\) could not be synced: kind\/bug \(Validation Failed[^)]*\), lgtm \(Validation Failed[^)]*\)$/))
  })

  it('dry-run logs what would change and writes nothing', async () => {
    process.env['INPUT_DRY-RUN'] = 'true'
    serveConfig()
    const writes = recordWrites(withChanges({ name: 'lgtm', color: '000000' }).filter(l => l.name !== 'kind/bug'))
    const info = vi.spyOn(core, 'info').mockImplementation(() => {})
    const setFailed = vi.spyOn(core, 'setFailed').mockImplementation(() => {})

    await handleCronJobs(dispatchContext())

    expect(writes).toEqual([])
    expect(setFailed).not.toHaveBeenCalled()
    const lines = info.mock.calls.map(([line]) => String(line))
    // the fixture's lgtm carries neither the configured color nor any description, so both fields drift
    expect(lines).toEqual([
      `label-sync (dry-run): would create 1 [kind/bug], would update 1 [lgtm (color, description)], unchanged ${complete.length - 2}`,
    ])
  })

  it('dry-run lists every label it would create or update, comma-separated', async () => {
    process.env['INPUT_DRY-RUN'] = 'true'
    serveConfig()
    const writes = recordWrites(
      withChanges(
        { name: 'lgtm', color: '000000' },
        { name: 'ok-to-test', color: '15dd18', description: 'an older wording' },
      ).filter(l => l.name !== 'kind/bug' && l.name !== 'kind/cleanup'),
    )
    const info = vi.spyOn(core, 'info').mockImplementation(() => {})

    const result = await labelSync(dispatchContext())

    expect(writes).toEqual([])
    expect(result).toEqual({ created: [], updated: [], unchanged: complete.length - 4, failures: [] })
    expect(info.mock.calls.map(([line]) => String(line))).toEqual([
      `label-sync (dry-run): would create 2 [kind/bug, kind/cleanup], would update 2 [lgtm (color, description), ok-to-test (description)], unchanged ${complete.length - 4}`,
    ])
  })

  it('fails the run when the repository labels cannot be listed', async () => {
    serveConfig()
    const writes: Write[] = []
    server.use(
      http.get(`${repo}/labels`, () => json({ message: 'boom' }, 500)),
      http.post(`${repo}/labels`, async ({ request }) => {
        writes.push({ method: 'POST', body: await request.json() })
        return json({}, 201)
      }),
    )

    await expect(labelSync(dispatchContext())).rejects.toThrow('could not list the repository labels')
    expect(writes).toEqual([])
  })

  it('fails the run when the configuration cannot be loaded', async () => {
    server.use(
      http.get(`${repo}/contents/.github%2Fprow.yaml`, utils.mockResponse(500, { message: 'boom' })),
      // end the organization tier on its first probe: its chain would otherwise outlive this test (see configFoundAt)
      ...utils.configFoundAt('Codertocat/.project:prow.yaml', '.github/prow.yaml'),
    )
    const writes = recordWrites([])
    const setFailed = vi.spyOn(core, 'setFailed').mockImplementation(() => {})

    await handleCronJobs(dispatchContext())

    expect(writes).toEqual([])
    expect(setFailed).toHaveBeenCalledWith(expect.stringContaining('could not load prow config'))
  })

  it('logs that only the built-in defaults apply when no configuration is found', async () => {
    server.use(...utils.noOrgOrRepoConfigExcept())
    recordWrites([])
    const debug = vi.spyOn(core, 'debug').mockImplementation(() => {})
    vi.spyOn(core, 'info').mockImplementation(() => {})

    await labelSync(dispatchContext())

    expect(debug).toHaveBeenCalledWith(expect.stringContaining('labels from the built-in defaults only'))
  })

  it('names each configuration source the labels came from, comma-separated', async () => {
    serveConfig()
    // registered after serveConfig so this handler, not its 404, answers the org probe
    const orgFile = structuredClone(labelFileContents)
    orgFile.content = Buffer.from('labels:\n  labels:\n    - from-org\n').toString('base64')
    server.use(http.get(utils.contentsUrl('Codertocat/.github:prow.yaml'), utils.mockResponse(200, orgFile)))
    recordWrites([])
    const debug = vi.spyOn(core, 'debug').mockImplementation(() => {})
    vi.spyOn(core, 'info').mockImplementation(() => {})

    await labelSync(dispatchContext())

    expect(debug).toHaveBeenCalledWith(expect.stringContaining('labels from Codertocat/.github:prow.yaml, Codertocat/Hello-World:.github/prow.yaml'))
  })

  it('records a write refused with a non-Error value by its string form', async () => {
    serveConfig()
    const writes = recordWrites([])
    vi.mocked(octokitFactory.newOctokitFromInputs).mockImplementationOnce(() => {
      const real = new Octokit({ auth: 'some-token', baseUrl: utils.api })
      const refused = vi.fn().mockRejectedValue('offline')
      const issues = Object.create(real.issues, {
        createLabel: { value: (params: NonNullable<Parameters<typeof real.issues.createLabel>[0]>) => (params.name === 'kind/bug' ? refused() : real.issues.createLabel(params)) },
      })
      return Object.create(real, { issues: { value: issues } })
    })
    const logError = vi.spyOn(core, 'error').mockImplementation(() => {})
    vi.spyOn(core, 'info').mockImplementation(() => {})

    const run = labelSync(dispatchContext())

    await expect(run).rejects.toThrow('1 label(s) could not be synced: kind/bug (offline)')
    expect(logError).toHaveBeenCalledWith('label-sync: could not sync kind/bug: offline')
    expect(writes.map(w => (w.body as { name: string }).name)).toEqual(complete.map(l => l.name).filter(n => n !== 'kind/bug'))
  })

  it('runs next to an unknown job, which still fails the run', async () => {
    utils.setupJobsEnv('label-sync bogus')
    serveConfig()
    const writes = recordWrites(complete)
    const setFailed = vi.spyOn(core, 'setFailed').mockImplementation(() => {})

    await handleCronJobs(dispatchContext())

    expect(writes).toEqual([])
    expect(setFailed).toHaveBeenCalledWith(expect.stringContaining('could not execute bogus'))
  })

  it('jobs: lgtm label-sync runs both jobs', async () => {
    utils.setupJobsEnv('lgtm label-sync')
    serveConfig()
    const writes = recordWrites(complete.filter(l => l.name !== 'documentation'))
    const mergeReq = new utils.ObserveRequest()
    server.use(
      http.get(`${repo}/pulls`, () => {
        const payload = structuredClone(listPullReqs)
        payload[0].labels[0].name = 'lgtm'
        return json(payload)
      }),
      http.get(`${repo}/pulls/2`, () => {
        const payload = structuredClone(listPullReqs[0])
        payload.labels[0].name = 'lgtm'
        return json({ ...payload, mergeable: true, mergeable_state: 'clean' })
      }),
      utils.lgtmStatus(),
      http.put(`${repo}/pulls/2/merge`, utils.mockResponse(200, null, mergeReq)),
      // the dispatch payload names no default branch, so the lgtm job's gate asks the api before listing the tree
      http.get(repo, utils.mockResponse(200, { default_branch: 'master' })),
      utils.defaultBranchTree(),
    )
    const setFailed = vi.spyOn(core, 'setFailed').mockImplementation(() => {})

    await handleCronJobs(dispatchContext())

    await expect(mergeReq.called()).resolves.toBe('called')
    expect(writes).toEqual([{ method: 'POST', body: { name: 'documentation' } }])
    expect(setFailed).not.toHaveBeenCalled()
  })
})
