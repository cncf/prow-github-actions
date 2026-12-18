import type { Octokit } from '@octokit/rest'
import type { Context } from './context'
import * as yaml from 'js-yaml'
import { platform } from '../platform'

import { decodeContent } from './base64'
import { parseDuration } from './duration'

/** one allowed value of a label section, optionally with GitHub label metadata */
export interface LabelValue {
  name: string
  /** six hex digits without the leading '#' */
  color?: string
  description?: string
}

/** one label family, ex: the `kind` key */
export interface LabelSection {
  /** the allowed values, ex: ['bug', 'cleanup'] */
  values: string[]
  /** replace any existing '<prefix>/*' labels instead of stacking them */
  exclusive?: boolean
  /** the values with their color and description; a plain string is `{ name }` */
  definitions: LabelValue[]
}

export interface RequireMatchingLabel {
  regexp: string
  missing_label: string
  issues?: boolean
  prs?: boolean
  missing_comment?: string
  grace_period_duration?: string
}

export type MergeMethod = 'merge' | 'squash' | 'rebase'

/** `auto`: detect a required merge queue per pull request and enqueue instead of merging; `off`: always `PUT /merge` */
export type MergeQueueMode = 'auto' | 'off'

export interface TideConfig {
  labels?: string[]
  missing_labels?: string[]
  merge_method?: MergeMethod
  /** evaluate and merge on pull_request, pull_request_review and check_suite events; default true */
  merge_on_events?: boolean
  /** default `auto` */
  merge_queue?: MergeQueueMode
}

/** TideConfig with every default applied, see resolveTide */
export interface ResolvedTide {
  labels: string[]
  missing_labels: string[]
  merge_method: MergeMethod
  merge_on_events: boolean
  merge_queue: MergeQueueMode
}

export interface HoldConfig {
  label?: string
}

export interface BlunderbussConfig {
  /** reviewers to request per pull request; default 2 */
  request_count?: number
  /** never leave the pull request with more requested reviewers than this */
  max_request_count?: number
  /** only consider `reviewers`, not `approvers`; default false */
  exclude_approvers?: boolean
  /** wait for `ready_for_review` on drafts; default true */
  ignore_drafts?: boolean
  /** pull request authors that never get reviewers assigned */
  ignore_authors?: string[]
  /** wait this long after `opened` (or `ready_for_review`) and request only if nobody asked for a review meanwhile, ex: `1h`; default 0, at most 24h; the `sweep` job does the request */
  delay?: string
}

export interface ApproveConfig {
  /** the author never counts as an approver of their own pull request; default false */
  require_self_approval?: boolean
  /** GitHub reviews neither add nor remove approvers; default false */
  ignore_review_state?: boolean
  /** `/lgtm` counts as `/approve`; default false */
  lgtm_acts_as_approve?: boolean
  /** keep an APPROVE review by the token on the head commit while `approved` is set; default false */
  github_review?: boolean
}

export interface LgtmConfig {
  /** record the head commit `/lgtm` reviewed as a `prow/lgtm` commit status and merge only while the head still carries it; default true */
  bind_to_commit?: boolean
}

export interface SweepConfig {
  /** how far back `updated_at` may be for a pull request to be evaluated by the `sweep` job, ex: `1h`; default 1h, capped at 24h */
  lookback?: string
}

/**
 * who may run a gated command: `anyone`; `collaborators`; `members` (org
 * member or collaborator); `trusted` (`authorization.users`, org member,
 * collaborator, or a reviewer or approver in the root OWNERS file)
 */
export type AuthorizationPolicy = 'anyone' | 'collaborators' | 'members' | 'trusted'

/** the policies `authorization.review` accepts; it never admits more than members and collaborators by membership alone */
export type ReviewAuthorizationPolicy = 'members' | 'trusted'

export interface AuthorizationConfig {
  /** label commands and their `/remove-` forms; default `anyone` */
  labels?: AuthorizationPolicy
  /** /hold, /hold cancel, /unhold, /remove-hold; default `anyone` */
  hold?: AuthorizationPolicy
  /** /close and /reopen, which the issue author may always run; default `collaborators` */
  close?: AuthorizationPolicy
  /** /lgtm, /approve, /retest, /test and /ok-to-test on repositories without OWNERS files; default `members` */
  review?: ReviewAuthorizationPolicy
  /** further trusted GitHub logins, compared case-insensitively; unioned across tiers */
  users?: string[]
}

/** AuthorizationConfig with every default applied and `users` lower-cased, see resolveAuthorization */
export interface ResolvedAuthorization {
  labels: AuthorizationPolicy
  hold: AuthorizationPolicy
  close: AuthorizationPolicy
  review: ReviewAuthorizationPolicy
  users: string[]
}

/**
 * the `cla` section: every commit author of a pull request must appear in a
 * signatures file, which the check reflects in a `<label_prefix>: yes` /
 * `<label_prefix>: no` label and a `prow/cla` commit status
 */
export interface ClaConfig {
  /** where the signatures live: `owner/repo:path[@ref]` (read with github-token) or an `https://` url; unset disables the check */
  signatures?: string
  /** the labels are `<label_prefix>: yes` and `<label_prefix>: no`; default `cla` */
  label_prefix?: string
  /** commit authors never checked, compared case-insensitively */
  ignore?: string[]
  /**
   * email domains covered by a corporate CLA: a commit passes when GitHub links it to an
   * account and its author email is at one of them; `*.example.com` covers the subdomains
   */
  domains?: string[]
  /** commits authored by a GitHub App (`type: Bot`) need no signature; default true */
  allow_bots?: boolean
  /** the CLA text the signers agree to, an https:// url linked from the bot's comment */
  document?: string
  /** appended to the comment that lists the missing signatures */
  instructions?: string
  /**
   * a label that waives the check for a pull request, ex: one that brings in upstream code: it
   * counts only while the last person to add it is an approver or reviewer in an OWNERS file
   * covering the pull request's changes
   */
  exempt_label?: string
}

/** ClaConfig with every default applied and `ignore` lower-cased, see resolveCla */
export interface ResolvedCla {
  signatures?: string
  label_prefix: string
  ignore: string[]
  domains: string[]
  allow_bots: boolean
  document?: string
  instructions?: string
  exempt_label?: string
}

export interface ProwConfig {
  labels: Record<string, LabelSection>
  require_matching_label: RequireMatchingLabel[]
  tide: TideConfig
  hold: HoldConfig
  blunderbuss: BlunderbussConfig
  approve: ApproveConfig
  lgtm: LgtmConfig
  sweep: SweepConfig
  authorization: AuthorizationConfig
  cla: ClaConfig
  /** every file that contributed, lowest precedence first, as `owner/repo:path` or a url */
  sources: string[]
}

const mergeMethods = ['merge', 'squash', 'rebase'] as const
const mergeQueueModes = ['auto', 'off'] as const
const colorPattern = /^[0-9a-f]{6}$/i

export const defaultHoldLabel = 'do-not-merge/hold'
export const defaultTideLabels = ['lgtm']
/** the `tide.labels` default of a repository with OWNERS files, where the approve plugin manages `approved` */
export const defaultOwnersTideLabels = ['lgtm', 'approved']
// `hold` stays in the deny-list while repositories still carry the pre-do-not-merge/hold label
export const defaultTideMissingLabels = ['do-not-merge/*', 'needs-rebase', 'hold']

// top level keys of the new form other than `labels`
const reservedKeys = ['require_matching_label', 'tide', 'hold', 'blunderbuss', 'approve', 'lgtm', 'sweep', 'authorization', 'cla'] as const
const claKeys = ['signatures', 'label_prefix', 'ignore', 'domains', 'allow_bots', 'document', 'instructions', 'exempt_label'] as const
/** a contributor signs by commenting exactly this, the phrase CLA Assistant asks for */
export const claSignPhrase = 'I have read the CLA Document and I hereby sign the CLA'
// a DNS name of two or more labels, each 1-63 letters, digits or inner hyphens
const domainPattern = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/
export const defaultClaLabelPrefix = 'cla'

const authorizationPolicies = ['anyone', 'collaborators', 'members', 'trusted'] as const
const reviewAuthorizationPolicies = ['members', 'trusted'] as const
const authorizationKeys = ['labels', 'hold', 'close', 'review', 'users'] as const

/** today's gates: label commands and /hold open to anyone, /close collaborators, review members */
export const defaultAuthorization: ResolvedAuthorization = {
  labels: 'anyone',
  hold: 'anyone',
  close: 'collaborators',
  review: 'members',
  users: [],
}

export const defaultSweepLookback = '1h'
export const maxBlunderbussDelayMs = 24 * 3_600_000
export const maxSweepLookbackMs = 24 * 3_600_000

/** repositories of the owner that may hold an organization wide prow.yaml, in precedence order */
export const orgConfigRepos = ['.project', '.github']
export const orgConfigPath = 'prow.yaml'

/** paths probed in the event repository, in precedence order */
export const repoConfigPaths = [
  '.github/prow.yaml',
  '.github/prowlabels.yaml',
  'prow.yaml',
  '.prowlabels.yaml',
  '.github/prow.yml',
  '.github/prowlabels.yml',
  'prow.yml',
  '.prowlabels.yml',
]

const explicitSourcePattern = /^([^/\s:@]+)\/([^/\s:@]+):([^@\s]+)(?:@(\S+))?$/

interface Tier {
  source: string
  config: Partial<ProwConfig>
}

/**
 * loadProwConfig resolves the configuration that applies to the event
 * repository: an organization tier (`<owner>/.project` then `<owner>/.github`,
 * `prow.yaml`) or, when the `config` input is set, that explicit source
 * instead; then the repository's own file layered on top. The result is
 * memoized per repository for the duration of the run.
 *
 * @param octokit - a hydrated github client
 * @param context - the github actions event context
 */
export function loadProwConfig(octokit: Octokit, context: Context): Promise<ProwConfig> {
  const key = `${context.repo.owner}/${context.repo.repo}`
  const cache = platform().state().configs as Map<string, Promise<ProwConfig>>
  let pending = cache.get(key)
  if (pending === undefined) {
    pending = load(octokit, context)
    cache.set(key, pending)
  }
  return pending
}

async function load(octokit: Octokit, context: Context): Promise<ProwConfig> {
  const input = platform().inputs.get('config', { required: false }).trim()
  // an input that names no source is refused before any request is made
  const explicit = input === '' ? undefined : parseExplicitSource(input)

  // the org and repo tiers do not depend on each other, so probe both at once; a failure is raised only
  // once both have settled, so that no probe is still in flight when loading returns
  const settled = await Promise.allSettled([
    explicit === undefined ? loadOrgTier(octokit, context) : loadExplicitTier(octokit, explicit),
    loadRepoTier(octokit, context),
  ])
  const [base, repo] = settled.map((result) => {
    if (result.status === 'rejected') {
      throw result.reason
    }
    return result.value
  })

  const tiers = [base, repo].filter((tier): tier is Tier => tier !== undefined)
  const merged = tiers.reduce<Partial<ProwConfig>>((acc, tier) => mergeProwConfig(acc, tier.config), {})
  const sources = tiers.map(tier => tier.source)

  platform().log.debug(sources.length === 0 ? 'no prow configuration found' : `prow configuration loaded from ${sources.join(', ')}`)

  return { ...mergeProwConfig({}, merged), sources }
}

async function loadOrgTier(octokit: Octokit, context: Context): Promise<Tier | undefined> {
  const { owner } = context.repo

  // the event repository is the org config repo itself: its file is the repo tier
  return firstFound(orgConfigRepos.filter(repo => repo !== context.repo.repo).map(repo => ({
    source: `${owner}/${repo}:${orgConfigPath}`,
    file: { owner, repo, path: orgConfigPath },
    failure: 'could not load organization prow config from',
  })), octokit)
}

async function loadRepoTier(octokit: Octokit, context: Context): Promise<Tier | undefined> {
  return firstFound(repoConfigPaths.map(path => ({
    source: `${context.repo.owner}/${context.repo.repo}:${path}`,
    file: { ...context.repo, path },
    failure: 'could not load prow config from',
  })), octokit)
}

interface Probe {
  source: string
  file: { owner: string, repo: string, path: string }
  failure: string
}

// probes every candidate at once and settles in precedence order: the first that exists wins, and an
// error stops the walk only when no candidate before it exists, as probing one after another would.
// It returns only once every probe has answered, so that none is still in flight afterwards.
async function firstFound(probes: Probe[], octokit: Octokit): Promise<Tier | undefined> {
  const settled = await Promise.allSettled(probes.map(probe => fetchRepoFile(octokit, probe.file)))

  for (const [i, probe] of probes.entries()) {
    const result = settled[i]
    if (result.status === 'rejected') {
      throw new Error(`${probe.failure} ${probe.source}: ${result.reason}`)
    }

    if (result.value !== undefined) {
      return { source: probe.source, config: parseProwConfig(probe.source, result.value) }
    }
  }

  return undefined
}

export type ExplicitSource
  = | { kind: 'url', input: string }
    | { kind: 'repo', input: string, file: { owner: string, repo: string, path: string, ref?: string } }

export function parseExplicitSource(input: string, name = 'config'): ExplicitSource {
  if (input.startsWith('http://')) {
    throw new Error(`${name}: http:// sources are not allowed, use https://`)
  }

  if (input.startsWith('https://')) {
    return { kind: 'url', input }
  }

  const match = explicitSourcePattern.exec(input)
  if (match === null) {
    throw new Error(`${name}: expected owner/repo:path[@ref] or an https:// url, got '${input}'`)
  }

  const [, owner, repo, path, ref] = match
  return { kind: 'repo', input, file: { owner, repo, path, ref } }
}

async function loadExplicitTier(octokit: Octokit, source: ExplicitSource): Promise<Tier> {
  const { input } = source
  if (source.kind === 'url') {
    return { source: input, config: parseProwConfig(input, await fetchUrl(input)) }
  }

  let text: string | undefined
  try {
    text = await fetchRepoFile(octokit, source.file)
  }
  catch (e) {
    throw new Error(`could not load prow config from ${input}: ${e}`)
  }
  if (text === undefined) {
    throw new Error(`could not load prow config from ${input}: not found`)
  }

  return { source: input, config: parseProwConfig(input, text) }
}

/**
 * readSource reads a file named the way the `config` input names one:
 * `owner/repo:path[@ref]`, read with the given client, or an `https://` url,
 * fetched anonymously. A missing file is an error.
 *
 * @param octokit - a hydrated github client
 * @param input - the source, ex: `my-org/cla:signatures.json@main`
 * @param what - what the file is, for the error messages, ex: `cla signatures`
 */
export async function readSource(octokit: Octokit, input: string, what: string): Promise<string> {
  const source = parseExplicitSource(input, what)
  if (source.kind === 'url') {
    return fetchUrl(input, what)
  }

  let text: string | undefined
  try {
    text = await fetchRepoFile(octokit, source.file)
  }
  catch (e) {
    throw new Error(`could not load ${what} from ${input}: ${e}`)
  }
  if (text === undefined) {
    throw new Error(`could not load ${what} from ${input}: not found`)
  }
  return text
}

// resolves to undefined when the repository or the file does not exist
async function fetchRepoFile(
  octokit: Octokit,
  file: { owner: string, repo: string, path: string, ref?: string },
): Promise<string | undefined> {
  let data: unknown
  try {
    data = (await octokit.repos.getContent(file)).data
  }
  catch (e) {
    if (isNotFound(e)) {
      return undefined
    }
    throw e
  }

  if (!isMapping(data) || typeof data.content !== 'string' || typeof data.encoding !== 'string') {
    throw new TypeError(`${file.path} is not a file`)
  }

  return decodeContent(data.content, data.encoding)
}

async function fetchUrl(url: string, what = 'prow config'): Promise<string> {
  let response: Response
  try {
    response = await fetch(url, { signal: AbortSignal.timeout(5000) })
  }
  catch (e) {
    throw new Error(`could not load ${what} from ${url}: ${e}`)
  }

  if (!response.ok) {
    throw new Error(`could not load ${what} from ${url}: HTTP ${response.status}`)
  }

  return response.text()
}

function isNotFound(error: unknown): boolean {
  return isMapping(error) && error.status === 404
}

/**
 * parseProwConfig parses one prow.yaml (or legacy .prowlabels.yaml) document.
 *
 * Both forms share one file. Legacy documents are a flat map of label
 * sections, and one of those sections is commonly named `labels` (the /label
 * allowlist, a plain list). So: a top level `labels` that is a *mapping* marks
 * the new form, where `require_matching_label`, `tide`, `hold`, `blunderbuss`,
 * `approve`, `lgtm`, `sweep` and `authorization` may sit alongside it and the /label allowlist is the section `labels.labels`. A
 * document without `labels` that carries one of those reserved keys is also
 * the new form. Anything else is a legacy document and every key must be a
 * label section.
 *
 * @param source - where the document came from, used in error messages only
 * @param text - the yaml text
 */
export function parseProwConfig(source: string, text: string): Partial<ProwConfig> {
  // a comment-only file holds zero documents, which yaml.load rejects; more than one is refused as yaml.load does
  const documents: unknown[] = yaml.loadAll(text)
  if (documents.length > 1) {
    throw new yaml.YAMLException('expected a single document in the stream, but found more')
  }
  const loaded = documents[0]

  if (loaded === undefined || loaded === null) {
    return {}
  }

  if (!isMapping(loaded)) {
    throw new Error(`${source}: yaml malformed, expected a mapping at the top level`)
  }

  const isNewForm = isMapping(loaded.labels)
    || (loaded.labels === undefined && reservedKeys.some(key => key in loaded))

  if (!isNewForm) {
    return { labels: normalizeSections(loaded) }
  }

  const config: Partial<ProwConfig> = {}

  if (loaded.labels !== undefined) {
    config.labels = normalizeSections(loaded.labels as Record<string, unknown>)
  }
  if (loaded.require_matching_label !== undefined) {
    config.require_matching_label = normalizeRequireMatchingLabel(source, loaded.require_matching_label)
  }
  if (loaded.tide !== undefined) {
    config.tide = normalizeTide(source, loaded.tide)
  }
  if (loaded.hold !== undefined) {
    config.hold = normalizeHold(source, loaded.hold)
  }
  if (loaded.blunderbuss !== undefined) {
    config.blunderbuss = normalizeBlunderbuss(source, loaded.blunderbuss)
  }
  if (loaded.approve !== undefined) {
    config.approve = normalizeApprove(source, loaded.approve)
  }
  if (loaded.lgtm !== undefined) {
    config.lgtm = normalizeLgtm(source, loaded.lgtm)
  }
  if (loaded.sweep !== undefined) {
    config.sweep = normalizeSweep(source, loaded.sweep)
  }
  if (loaded.authorization !== undefined) {
    config.authorization = normalizeAuthorization(source, loaded.authorization)
  }
  if (loaded.cla !== undefined) {
    config.cla = normalizeCla(source, loaded.cla)
  }

  const unknown = Object.keys(loaded).filter(key => key !== 'labels' && !(reservedKeys as readonly string[]).includes(key))
  if (unknown.length > 0) {
    platform().log.debug(`${source}: ignoring unknown top level keys: ${unknown.join(', ')}`)
  }

  return config
}

function normalizeSections(sections: Record<string, unknown>): Record<string, LabelSection> {
  return Object.fromEntries(
    Object.entries(sections).map(([key, section]) => [key, normalizeSection(key, section)]),
  )
}

/**
 * normalizeSection accepts a plain list of values or a mapping
 * `{ values: [...], exclusive: bool }`; a value is a string or
 * `{ name, color?, description? }`.
 *
 * @param key - the section name, used in error messages
 * @param section - the raw yaml value
 */
export function normalizeSection(key: string, section: unknown): LabelSection {
  if (Array.isArray(section)) {
    const definitions = normalizeValues(key, section)
    return { values: definitions.map(d => d.name), definitions }
  }

  if (
    isMapping(section)
    && Array.isArray(section.values)
    && (section.exclusive === undefined || typeof section.exclusive === 'boolean')
  ) {
    const definitions = normalizeValues(key, section.values)
    return { values: definitions.map(d => d.name), exclusive: section.exclusive, definitions }
  }

  throw malformedSection(key)
}

function normalizeValues(key: string, values: unknown[]): LabelValue[] {
  return values.map((value) => {
    if (typeof value === 'string') {
      return { name: value }
    }

    if (
      isMapping(value)
      && typeof value.name === 'string'
      && (value.color === undefined || typeof value.color === 'string')
      && (value.description === undefined || typeof value.description === 'string')
    ) {
      if (value.color !== undefined && !colorPattern.test(value.color)) {
        throw new Error(`${key}: invalid color '${value.color}' for label '${value.name}', expected 6 hex digits`)
      }
      return stripUndefined({ name: value.name, color: value.color, description: value.description })
    }

    throw malformedSection(key)
  })
}

function malformedSection(key: string): Error {
  return new Error(
    `${key}: yaml malformed, expected a list of values or { values: [...], exclusive: bool }`,
  )
}

function normalizeRequireMatchingLabel(source: string, raw: unknown): RequireMatchingLabel[] {
  if (!Array.isArray(raw)) {
    throw new TypeError(`${source}: require_matching_label must be a list`)
  }

  return raw.map((entry, i) => {
    const at = `${source}: require_matching_label[${i}]`
    if (!isMapping(entry)) {
      throw new Error(`${at}: expected a mapping with regexp and missing_label`)
    }

    if (typeof entry.regexp !== 'string') {
      throw new TypeError(`${at}: regexp must be a string`)
    }
    try {
      void new RegExp(entry.regexp)
    }
    catch (e) {
      throw new Error(`${at}: regexp does not compile: ${e}`)
    }

    if (typeof entry.missing_label !== 'string' || entry.missing_label === '') {
      throw new Error(`${at}: missing_label must be a non-empty string`)
    }

    for (const flag of ['issues', 'prs'] as const) {
      if (entry[flag] !== undefined && typeof entry[flag] !== 'boolean') {
        throw new Error(`${at}: ${flag} must be a boolean`)
      }
    }
    for (const field of ['missing_comment', 'grace_period_duration'] as const) {
      if (entry[field] !== undefined && typeof entry[field] !== 'string') {
        throw new Error(`${at}: ${field} must be a string`)
      }
    }

    // like Prow's plugin, a rule that names neither applies to both
    const neither = entry.issues === undefined && entry.prs === undefined

    return stripUndefined({
      regexp: entry.regexp,
      missing_label: entry.missing_label,
      issues: neither ? true : entry.issues as boolean | undefined,
      prs: neither ? true : entry.prs as boolean | undefined,
      missing_comment: entry.missing_comment as string | undefined,
      grace_period_duration: entry.grace_period_duration as string | undefined,
    })
  })
}

function normalizeTide(source: string, raw: unknown): TideConfig {
  if (!isMapping(raw)) {
    throw new Error(`${source}: tide must be a mapping`)
  }

  for (const field of ['labels', 'missing_labels'] as const) {
    if (raw[field] !== undefined && !isLabelList(raw[field])) {
      throw new Error(`${source}: tide.${field} must be a list of label names`)
    }
  }

  if (raw.merge_method !== undefined && !(mergeMethods as readonly unknown[]).includes(raw.merge_method)) {
    throw new Error(`${source}: tide.merge_method must be one of ${mergeMethods.join(', ')}`)
  }

  if (raw.merge_on_events !== undefined && typeof raw.merge_on_events !== 'boolean') {
    throw new Error(`${source}: tide.merge_on_events must be a boolean`)
  }

  if (raw.merge_queue !== undefined && !(mergeQueueModes as readonly unknown[]).includes(raw.merge_queue)) {
    throw new Error(`${source}: tide.merge_queue must be one of ${mergeQueueModes.join(', ')}`)
  }

  return stripUndefined({
    labels: raw.labels as string[] | undefined,
    missing_labels: raw.missing_labels as string[] | undefined,
    merge_method: raw.merge_method as TideConfig['merge_method'],
    merge_on_events: raw.merge_on_events as boolean | undefined,
    merge_queue: raw.merge_queue as TideConfig['merge_queue'],
  })
}

function normalizeHold(source: string, raw: unknown): HoldConfig {
  if (!isMapping(raw)) {
    throw new Error(`${source}: hold must be a mapping`)
  }

  if (raw.label !== undefined && (typeof raw.label !== 'string' || raw.label === '')) {
    throw new Error(`${source}: hold.label must be a non-empty string`)
  }

  return stripUndefined({ label: raw.label as string | undefined })
}

function normalizeBlunderbuss(source: string, raw: unknown): BlunderbussConfig {
  if (!isMapping(raw)) {
    throw new Error(`${source}: blunderbuss must be a mapping`)
  }

  for (const field of ['request_count', 'max_request_count'] as const) {
    if (raw[field] !== undefined && !(Number.isInteger(raw[field]) && (raw[field] as number) >= 1)) {
      throw new Error(`${source}: blunderbuss.${field} must be an integer of at least 1`)
    }
  }
  if (raw.max_request_count !== undefined && (raw.max_request_count as number) < ((raw.request_count as number | undefined) ?? 1)) {
    throw new Error(`${source}: blunderbuss.max_request_count must not be lower than request_count`)
  }

  for (const field of ['exclude_approvers', 'ignore_drafts'] as const) {
    if (raw[field] !== undefined && typeof raw[field] !== 'boolean') {
      throw new Error(`${source}: blunderbuss.${field} must be a boolean`)
    }
  }

  if (raw.ignore_authors !== undefined && !isStringList(raw.ignore_authors)) {
    throw new Error(`${source}: blunderbuss.ignore_authors must be a list of GitHub usernames`)
  }

  if (raw.delay !== undefined) {
    if (typeof raw.delay !== 'string') {
      throw new TypeError(`${source}: blunderbuss.delay must be a duration string such as 1h or 30m`)
    }
    let ms: number
    try {
      ms = parseDuration(raw.delay, 'blunderbuss.delay')
    }
    catch (e) {
      // parseDuration throws only Error
      throw new Error(`${source}: ${e instanceof Error ? e.message : /* v8 ignore next -- non-Error arm unreachable from dist/index.js; configBlunderbussDelay.test.ts drives it */ e}`)
    }
    if (ms > maxBlunderbussDelayMs) {
      throw new Error(`${source}: blunderbuss.delay must not be longer than 24h`)
    }
  }

  return stripUndefined({
    request_count: raw.request_count as number | undefined,
    max_request_count: raw.max_request_count as number | undefined,
    exclude_approvers: raw.exclude_approvers as boolean | undefined,
    ignore_drafts: raw.ignore_drafts as boolean | undefined,
    ignore_authors: raw.ignore_authors as string[] | undefined,
    delay: raw.delay as string | undefined,
  })
}

const approveFlags = ['require_self_approval', 'ignore_review_state', 'lgtm_acts_as_approve', 'github_review'] as const

function normalizeApprove(source: string, raw: unknown): ApproveConfig {
  if (!isMapping(raw)) {
    throw new Error(`${source}: approve must be a mapping`)
  }

  for (const field of approveFlags) {
    if (raw[field] !== undefined && typeof raw[field] !== 'boolean') {
      throw new Error(`${source}: approve.${field} must be a boolean`)
    }
  }

  return stripUndefined(Object.fromEntries(approveFlags.map(field => [field, raw[field] as boolean | undefined])) as ApproveConfig)
}

function normalizeLgtm(source: string, raw: unknown): LgtmConfig {
  if (!isMapping(raw)) {
    throw new Error(`${source}: lgtm must be a mapping`)
  }

  if (raw.bind_to_commit !== undefined && typeof raw.bind_to_commit !== 'boolean') {
    throw new Error(`${source}: lgtm.bind_to_commit must be a boolean`)
  }

  return stripUndefined({ bind_to_commit: raw.bind_to_commit as boolean | undefined })
}

function normalizeSweep(source: string, raw: unknown): SweepConfig {
  if (!isMapping(raw)) {
    throw new Error(`${source}: sweep must be a mapping`)
  }

  if (raw.lookback !== undefined) {
    if (typeof raw.lookback !== 'string') {
      throw new TypeError(`${source}: sweep.lookback must be a duration string such as 1h or 30m`)
    }
    let ms: number
    try {
      ms = parseDuration(raw.lookback, 'sweep.lookback')
    }
    catch (e) {
      // parseDuration throws only Error
      throw new Error(`${source}: ${e instanceof Error ? e.message : /* v8 ignore next -- non-Error arm unreachable from dist/index.js; configSweep.test.ts drives it */ e}`)
    }
    if (ms <= 0) {
      throw new Error(`${source}: sweep.lookback must be longer than 0`)
    }
  }

  return stripUndefined({ lookback: raw.lookback as string | undefined })
}

function normalizeAuthorization(source: string, raw: unknown): AuthorizationConfig {
  if (!isMapping(raw)) {
    throw new Error(`${source}: authorization must be a mapping`)
  }

  const unknown = Object.keys(raw).find(key => !(authorizationKeys as readonly string[]).includes(key))
  if (unknown !== undefined) {
    throw new Error(`${source}: authorization.${unknown} is not a known key, expected one of ${authorizationKeys.join(', ')}`)
  }

  for (const field of ['labels', 'hold', 'close'] as const) {
    if (raw[field] !== undefined && !(authorizationPolicies as readonly unknown[]).includes(raw[field])) {
      throw new Error(`${source}: authorization.${field} must be one of ${authorizationPolicies.join(', ')}`)
    }
  }

  if (raw.review !== undefined && !(reviewAuthorizationPolicies as readonly unknown[]).includes(raw.review)) {
    throw new Error(`${source}: authorization.review must be one of ${reviewAuthorizationPolicies.join(', ')}`)
  }

  const users = raw.users === undefined ? undefined : normalizeLogins(raw.users)
  if (users === null) {
    throw new Error(`${source}: authorization.users must be a list of logins`)
  }

  return stripUndefined({
    labels: raw.labels as AuthorizationPolicy | undefined,
    hold: raw.hold as AuthorizationPolicy | undefined,
    close: raw.close as AuthorizationPolicy | undefined,
    review: raw.review as ReviewAuthorizationPolicy | undefined,
    users,
  })
}

function normalizeCla(source: string, raw: unknown): ClaConfig {
  if (!isMapping(raw)) {
    throw new Error(`${source}: cla must be a mapping`)
  }

  const unknown = Object.keys(raw).find(key => !(claKeys as readonly string[]).includes(key))
  if (unknown !== undefined) {
    throw new Error(`${source}: cla.${unknown} is not a known key, expected one of ${claKeys.join(', ')}`)
  }

  if (raw.signatures !== undefined) {
    if (typeof raw.signatures !== 'string' || raw.signatures.trim() === '') {
      throw new Error(`${source}: cla.signatures must be owner/repo:path[@ref] or an https:// url`)
    }
    // refuse a malformed source when the configuration loads, not on the first pull request
    parseExplicitSource(raw.signatures.trim(), `${source}: cla.signatures`)
  }

  if (raw.label_prefix !== undefined && (typeof raw.label_prefix !== 'string' || raw.label_prefix.trim() === '')) {
    throw new Error(`${source}: cla.label_prefix must be a non-empty string`)
  }

  const ignore = raw.ignore === undefined ? undefined : normalizeLogins(raw.ignore)
  if (ignore === null) {
    throw new Error(`${source}: cla.ignore must be a list of logins`)
  }

  const domains = raw.domains === undefined ? undefined : normalizeDomains(raw.domains)
  if (domains === null) {
    throw new Error(`${source}: cla.domains must be a list of email domains, ex: example.com or *.example.com`)
  }

  if (raw.allow_bots !== undefined && typeof raw.allow_bots !== 'boolean') {
    throw new Error(`${source}: cla.allow_bots must be a boolean`)
  }

  if (raw.document !== undefined && (typeof raw.document !== 'string' || !/^https:\/\/\S+$/.test(raw.document.trim()))) {
    throw new Error(`${source}: cla.document must be an https:// url`)
  }

  if (raw.instructions !== undefined && typeof raw.instructions !== 'string') {
    throw new Error(`${source}: cla.instructions must be a string`)
  }

  if (raw.exempt_label !== undefined && (typeof raw.exempt_label !== 'string' || raw.exempt_label.trim() === '')) {
    throw new Error(`${source}: cla.exempt_label must be a non-empty string`)
  }

  return stripUndefined({
    signatures: (raw.signatures as string | undefined)?.trim(),
    label_prefix: (raw.label_prefix as string | undefined)?.trim(),
    ignore,
    domains,
    allow_bots: raw.allow_bots as boolean | undefined,
    document: (raw.document as string | undefined)?.trim(),
    instructions: raw.instructions as string | undefined,
    exempt_label: (raw.exempt_label as string | undefined)?.trim(),
  })
}

// a GitHub login, or a GitHub App's `<slug>[bot]`; no leading `@`, no inner spaces
const loginPattern = /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\[bot\])?$/

// the trimmed logins, or null when the value is not a list of valid logins
// lower-cased, a leading `@` dropped; null when any entry is not a domain or a `*.` wildcard of one
function normalizeDomains(value: unknown): string[] | null {
  if (!isStringList(value)) {
    return null
  }
  const domains = value.map(entry => entry.trim().toLowerCase().replace(/^@/, ''))
  const valid = domains.every(domain => domainPattern.test(domain.startsWith('*.') ? domain.slice(2) : domain))
  return valid ? [...new Set(domains)] : null
}

function normalizeLogins(value: unknown): string[] | null {
  if (!isStringList(value)) {
    return null
  }
  const logins = value.map(login => login.trim())
  return logins.every(login => loginPattern.test(login)) ? logins : null
}

/**
 * resolveSweepLookback returns the sweep window in milliseconds: the
 * configured `sweep.lookback`, else 1h, never more than 24h.
 *
 * @param sweep - the merged sweep section
 */
export function resolveSweepLookback(sweep: SweepConfig): number {
  return Math.min(maxSweepLookbackMs, parseDuration(sweep.lookback ?? defaultSweepLookback, 'sweep.lookback'))
}

/**
 * mergeProwConfig layers `over` on top of `base`: label sections replace per
 * key, require_matching_label rules concatenate, tide, hold, blunderbuss,
 * approve, lgtm, sweep, authorization and cla shallow-merge, except that
 * `authorization.users` is the union of both tiers.
 *
 * @param base - the lower precedence tier
 * @param over - the higher precedence tier
 */
export function mergeProwConfig(base: Partial<ProwConfig>, over: Partial<ProwConfig>): Omit<ProwConfig, 'sources'> {
  return {
    labels: { ...base.labels, ...over.labels },
    require_matching_label: [...(base.require_matching_label ?? []), ...(over.require_matching_label ?? [])],
    tide: { ...base.tide, ...over.tide },
    hold: { ...base.hold, ...over.hold },
    blunderbuss: { ...base.blunderbuss, ...over.blunderbuss },
    approve: { ...base.approve, ...over.approve },
    lgtm: { ...base.lgtm, ...over.lgtm },
    sweep: { ...base.sweep, ...over.sweep },
    authorization: mergeAuthorization(base.authorization, over.authorization),
    cla: { ...base.cla, ...over.cla },
  }
}

// a repository adds its own trusted logins to the organization's instead of replacing them
function mergeAuthorization(base: AuthorizationConfig = {}, over: AuthorizationConfig = {}): AuthorizationConfig {
  if (base.users === undefined && over.users === undefined) {
    return { ...base, ...over }
  }

  const seen = new Set<string>()
  const users = [...(base.users ?? []), ...(over.users ?? [])].filter((login) => {
    const key = login.toLowerCase()
    if (seen.has(key)) {
      return false
    }
    seen.add(key)
    return true
  })

  return { ...base, ...over, users }
}

export interface ResolveTideOptions {
  /** the repository has OWNERS files, so the default gate also requires `approved` */
  hasOwners?: boolean
}

/**
 * resolveTide applies the defaults to a parsed tide section: `labels`
 * `['lgtm']`, or `['lgtm', 'approved']` when the repository has OWNERS files;
 * `missing_labels` the do-not-merge family, `needs-rebase` and `hold`. A
 * configured list replaces the default one, it does not extend it. The merge
 * method is `tide.merge_method`, else the `merge-method` action input, else
 * `merge`. `merge_on_events` defaults to true, `merge_queue` to `auto`.
 *
 * @param tide - the merged tide section
 * @param inputMergeMethod - the `merge-method` action input, if any
 * @param options - see ResolveTideOptions
 */
export function resolveTide(tide: TideConfig, inputMergeMethod = '', options: ResolveTideOptions = {}): ResolvedTide {
  return {
    labels: tide.labels ?? (options.hasOwners === true ? defaultOwnersTideLabels : defaultTideLabels),
    missing_labels: tide.missing_labels ?? defaultTideMissingLabels,
    merge_method: tide.merge_method ?? toMergeMethod(inputMergeMethod),
    merge_on_events: tide.merge_on_events ?? true,
    merge_queue: tide.merge_queue ?? 'auto',
  }
}

function toMergeMethod(input: string): MergeMethod {
  const method = input.trim().toLowerCase()
  if ((mergeMethods as readonly string[]).includes(method)) {
    return method as MergeMethod
  }
  if (method !== '') {
    platform().log.warning(`merge-method: ignoring '${input}', not one of ${mergeMethods.join(', ')}; merging with 'merge'`)
  }
  return 'merge'
}

/**
 * resolveHoldLabel returns the label `/hold` applies: `hold.label`, else
 * Prow's `do-not-merge/hold`.
 *
 * @param hold - the merged hold section
 */
export function resolveHoldLabel(hold: HoldConfig): string {
  return hold.label ?? defaultHoldLabel
}

/**
 * resolveAuthorization applies the defaults to a merged authorization
 * section, see defaultAuthorization, and lower-cases `users` so callers
 * compare logins case-insensitively.
 *
 * @param authorization - the merged authorization section
 */
export function resolveAuthorization(authorization: AuthorizationConfig): ResolvedAuthorization {
  return {
    labels: authorization.labels ?? defaultAuthorization.labels,
    hold: authorization.hold ?? defaultAuthorization.hold,
    close: authorization.close ?? defaultAuthorization.close,
    review: authorization.review ?? defaultAuthorization.review,
    users: (authorization.users ?? defaultAuthorization.users).map(login => login.toLowerCase()),
  }
}

/**
 * resolveCla applies the defaults to a merged cla section: labels prefixed
 * `cla`, bots allowed, nobody ignored. The check is off while `signatures` is
 * unset.
 *
 * @param cla - the merged cla section
 */
export function resolveCla(cla: ClaConfig): ResolvedCla {
  return {
    signatures: cla.signatures,
    label_prefix: cla.label_prefix ?? defaultClaLabelPrefix,
    ignore: (cla.ignore ?? []).map(login => login.toLowerCase()),
    domains: cla.domains ?? [],
    allow_bots: cla.allow_bots ?? true,
    document: cla.document,
    instructions: cla.instructions,
    exempt_label: cla.exempt_label,
  }
}

/**
 * claLabels names the two labels the CLA check manages.
 *
 * @param settings - the resolved cla section
 */
export function claLabels(settings: Pick<ResolvedCla, 'label_prefix'>): { yes: string, no: string } {
  return { yes: `${settings.label_prefix}: yes`, no: `${settings.label_prefix}: no` }
}

export function isMapping(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isStringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(item => typeof item === 'string')
}

function isLabelList(value: unknown): value is string[] {
  return isStringList(value) && value.every(item => item !== '')
}

// keeps parsed objects comparable with `toEqual` and free of `key: undefined` noise
function stripUndefined<T extends object>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as T
}
