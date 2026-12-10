import type { WipConfig } from '../../src/utils/config'
import { Buffer } from 'node:buffer'
import * as core from '@actions/core'
import { http } from 'msw'
import { setupServer } from 'msw/node'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { isWorkInProgress, wip, wipVerdict } from '../../src/plugins/wip'
import { handlePullReq } from '../../src/pullReq/handlePullReq'
import labelFileContents from '../fixtures/labels/labelFileContentsResp.json'
import pullReqOpenedEvent from '../fixtures/pullReq/pullReqOpenedEvent.json'
import * as utils from '../testUtils'

const server = setupServer()
utils.failTestOnUnhandledRequests(server)
beforeAll(() => server.listen(utils.failOnUnhandledRequest))
afterEach(() => server.resetHandlers())
afterAll(() => server.close())

const repo = `${utils.api}/repos/Codertocat/Hello-World`
const configPath = '.github/prow.yaml'
const label = 'do-not-merge/work-in-progress'
const defaults: WipConfig = {}

function serveConfig(text: string) {
  const file = structuredClone(labelFileContents)
  file.content = Buffer.from(text).toString('base64')
  server.use(
    http.get(utils.contentsUrl(configPath), utils.mockResponse(200, file)),
    ...utils.noOrgOrRepoConfigExcept(configPath),
  )
}

interface PrFields {
  title?: string
  draft?: boolean
  labels?: string[]
}

function prEvent(action: string, fields: PrFields = {}) {
  const payload = structuredClone(pullReqOpenedEvent) as Record<string, any>
  payload.action = action
  payload.pull_request.title = fields.title ?? 'Update the README'
  payload.pull_request.draft = fields.draft ?? false
  payload.pull_request.labels = (fields.labels ?? []).map(name => ({ name }))
  return new utils.MockContext(payload)
}

interface Writes {
  repoLabels: utils.ObserveRequest
  add: utils.ObserveRequest
  remove: utils.ObserveRequest
}

function serveWrites(repoLabels: string[] = [label]): Writes {
  const writes: Writes = { repoLabels: new utils.ObserveRequest(), add: new utils.ObserveRequest(), remove: new utils.ObserveRequest() }
  server.use(
    utils.repoHasLabels(repoLabels, writes.repoLabels),
    http.post(`${repo}/issues/1/labels`, utils.mockResponse(200, [], writes.add)),
    http.delete(`${repo}/issues/1/labels/:name`, utils.mockResponse(200, [], writes.remove)),
  )
  return writes
}

describe('isWorkInProgress', () => {
  it.each([
    'WIP: foo',
    '[WIP] foo',
    '(wip) foo',
    'wip foo',
    'Wip- foo',
  ])('matches the title %j with the Prow pattern', (title) => {
    expect(isWorkInProgress({ issueNumber: 1, title, isDraft: false, labels: [] }, defaults)).toBe(true)
  })

  it.each([
    'foo',
    'Wipe the cache',
    'fix: WIP handling',
    'WIP',
    '[[WIP]] foo',
  ])('does not match the title %j', (title) => {
    expect(isWorkInProgress({ issueNumber: 1, title, isDraft: false, labels: [] }, defaults)).toBe(false)
  })

  it('treats a draft as a work in progress unless drafts is off', () => {
    expect(isWorkInProgress({ issueNumber: 1, title: 'foo', isDraft: true, labels: [] }, defaults)).toBe(true)
    expect(isWorkInProgress({ issueNumber: 1, title: 'foo', isDraft: true, labels: [] }, { ...defaults, drafts: false })).toBe(false)
    expect(isWorkInProgress({ issueNumber: 1, title: 'WIP: foo', isDraft: true, labels: [] }, { ...defaults, drafts: false })).toBe(true)
  })

  it('applies a configured title_regexp, honouring a leading (?i)', () => {
    const settings = { title_regexp: '(?i)^draft:' }
    expect(isWorkInProgress({ issueNumber: 1, title: 'DRAFT: foo', isDraft: false, labels: [] }, settings)).toBe(true)
    expect(isWorkInProgress({ issueNumber: 1, title: 'WIP: foo', isDraft: false, labels: [] }, settings)).toBe(false)

    const sensitive = { title_regexp: '^DO NOT MERGE' }
    expect(isWorkInProgress({ issueNumber: 1, title: 'do not merge', isDraft: false, labels: [] }, sensitive)).toBe(false)
  })
})

describe('wipVerdict', () => {
  it('adds, removes or leaves the label, matching its name exactly', () => {
    expect(wipVerdict({ issueNumber: 1, title: 'WIP: foo', isDraft: false, labels: [] }, defaults)).toBe('add')
    expect(wipVerdict({ issueNumber: 1, title: 'WIP: foo', isDraft: false, labels: [label] }, defaults)).toBe('none')
    expect(wipVerdict({ issueNumber: 1, title: 'WIP: foo', isDraft: false, labels: ['DO-NOT-MERGE/Work-In-Progress'] }, defaults)).toBe('add')
    expect(wipVerdict({ issueNumber: 1, title: 'foo', isDraft: false, labels: [label, 'lgtm'] }, defaults)).toBe('remove')
    expect(wipVerdict({ issueNumber: 1, title: 'foo', isDraft: false, labels: [] }, defaults)).toBe('none')
  })
})

describe('wip handler', () => {
  let info: ReturnType<typeof vi.spyOn>
  let debug: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    utils.setupActionsEnv()
    info = vi.spyOn(core, 'info').mockImplementation(() => {})
    debug = vi.spyOn(core, 'debug').mockImplementation(() => {})
  })

  it.each(['opened', 'reopened', 'edited', 'ready_for_review'])('%s: adds the label to a pull request with a WIP title', async (action) => {
    serveConfig('wip: {}\n')
    const writes = serveWrites()

    await wip(prEvent(action, { title: '[WIP] Update the README' }))

    expect(await writes.add.body()).toEqual({ labels: [label] })
    await expect(writes.remove.notCalled()).resolves.toBe('not called')
    expect(info).toHaveBeenCalledWith(`wip: #1 is a work in progress, adding ${label}`)
  })

  it('converted_to_draft: adds the label to a draft', async () => {
    serveConfig('wip: {}\n')
    const writes = serveWrites()

    await wip(prEvent('converted_to_draft', { draft: true }))

    expect(await writes.add.body()).toEqual({ labels: [label] })
  })

  it('edited: removes the label once the title no longer says WIP', async () => {
    serveConfig('wip: {}\n')
    const writes = serveWrites()

    await wip(prEvent('edited', { labels: ['lgtm', label] }))

    await writes.remove.called()
    expect(writes.remove.ref?.url).toBe(`${repo}/issues/1/labels/do-not-merge%2Fwork-in-progress`)
    await expect(writes.add.notCalled()).resolves.toBe('not called')
    expect(info).toHaveBeenCalledWith(`wip: #1 is no longer a work in progress, removing ${label}`)
  })

  it('ready_for_review: removes the label from a former draft', async () => {
    serveConfig('wip: {}\n')
    const writes = serveWrites()

    await wip(prEvent('ready_for_review', { labels: [label] }))

    await expect(writes.remove.called()).resolves.toBe('called')
  })

  it('makes no request when the label is already right', async () => {
    serveConfig('wip: {}\n')
    const writes = serveWrites()

    await wip(prEvent('edited', { title: 'WIP: foo', labels: [label] }))
    await wip(prEvent('edited', { title: 'foo' }))

    await expect(writes.add.notCalled()).resolves.toBe('not called')
    await expect(writes.remove.notCalled()).resolves.toBe('not called')
    expect(writes.repoLabels.ref).toBeNull()
    expect(debug).toHaveBeenCalledWith(`wip: ${label} is already correct on #1`)
  })

  it('maintains a configured label and leaves drafts alone with drafts: false', async () => {
    serveConfig('wip:\n  label: wip\n  drafts: false\n')
    const writes = serveWrites(['wip'])

    await wip(prEvent('converted_to_draft', { draft: true, labels: ['wip'] }))

    await writes.remove.called()
    expect(writes.remove.ref?.url).toBe(`${repo}/issues/1/labels/wip`)
  })

  it('applies the defaults without a wip section', async () => {
    serveConfig('tide:\n  labels: [lgtm]\n')
    const writes = serveWrites()

    await wip(prEvent('opened', { title: 'WIP: foo' }))

    expect(await writes.add.body()).toEqual({ labels: [label] })
  })

  it.each(['synchronize', 'labeled', 'closed'])('skips %s without reading the configuration', async (action) => {
    await wip(prEvent(action, { title: 'WIP: foo' }))

    expect(debug).toHaveBeenCalledWith(`wip: skipping ${action} action`)
  })

  it('fails without a pull request in the payload', async () => {
    await expect(wip(new utils.MockContext({ action: 'opened' }))).rejects.toThrow('github context payload missing pull request')
  })

  it('refuses the label when the repository does not have it (run label-sync)', async () => {
    serveConfig('wip: {}\n')
    const writes = serveWrites(['lgtm'])

    await expect(wip(prEvent('opened', { title: 'WIP: foo' }))).rejects.toThrow(label)
    await expect(writes.add.notCalled()).resolves.toBe('not called')
  })

  it('runs from handlePullReq on converted_to_draft', async () => {
    utils.setupJobsEnv('')
    serveConfig('wip: {}\n')
    const writes = serveWrites()

    await handlePullReq(prEvent('converted_to_draft', { draft: true }))

    expect(await writes.add.body()).toEqual({ labels: [label] })
  })
})
