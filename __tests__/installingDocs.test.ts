import type { Mapping, Workflow } from './utils/workflowYaml'
import * as yaml from 'js-yaml'
import { describe, expect, it } from 'vitest'
import { mergeProwConfig, resolveTide } from '../src/utils/config'
import { desiredLabels } from '../src/utils/labelCatalog'
import { loadYaml, read } from './utils/workflowYaml'

const doc = 'docs/installing.md'
const reusableWorkflowPath = '.github/workflows/prow.yml'

const workflowCall = loadYaml<Workflow>(reusableWorkflowPath).on.workflow_call as { inputs: Mapping, secrets: Mapping }
const text = read(doc)
const lines = text.split('\n')

interface Row { name: string, fallback: string }

/** the `name | default` cells of the table whose header starts `<head> | `, in document order */
function table(head: string): Row[] {
  const header = lines.findIndex(line => line.startsWith(`${head} | `))
  expect(header, `${doc} has no \`${head} | ...\` table`).toBeGreaterThan(-1)
  const rows: Row[] = []
  for (const line of lines.slice(header + 2)) {
    const cells = line.split(' | ')
    if (cells.length < 3) {
      break
    }
    const name = /^`([a-z-]+)`$/.exec(cells[0])
    expect(name, `${doc}: table row "${cells[0]}" is not a backticked name`).not.toBeNull()
    rows.push({ name: name![1], fallback: cells[1] })
  }
  return rows
}

/** the fenced yaml block that follows the secrets table: the full caller example */
function callerExample(): Workflow {
  const header = lines.findIndex(line => line.startsWith('Secret | '))
  const start = lines.indexOf('```yaml', header)
  const end = lines.indexOf('```', start + 1)
  expect(start, `${doc}: no yaml block after the secrets table`).toBeGreaterThan(header)
  return yaml.load(lines.slice(start + 1, end).join('\n')) as Workflow
}

const zeroConfig = { ...mergeProwConfig({}, {}), sources: [] }

describe(`${doc} inputs and secrets agree with ${reusableWorkflowPath}`, () => {
  const inputs = table('Input')
  const secrets = table('Secret')

  it('lists every workflow_call input once, in the order the workflow declares them', () => {
    expect(inputs.map(row => row.name)).toEqual(Object.keys(workflowCall.inputs))
  })

  it('lists every workflow_call secret once and names them as the only ones the workflow reads', () => {
    const names = Object.keys(workflowCall.secrets)
    expect(secrets.map(row => row.name)).toEqual(names)
    expect(text).toContain(`reads only ${names.map(name => `\`${name}\``).join(' and ')}.`)
  })

  it('quotes the literal defaults the workflow declares', () => {
    const declared = Object.fromEntries(Object.entries(workflowCall.inputs).map(([name, input]) => [name, String((input as Mapping).default)]))
    const documented = Object.fromEntries(inputs.map(row => [row.name, row.fallback]))
    expect(documented.jobs).toBe(`\`${declared.jobs}\``)
    expect(documented['dry-run']).toBe(`\`${declared['dry-run']}\``)
    // an empty workflow default hands the choice to the action, so the doc shows what the action then does
    expect(declared['merge-method']).toBe('')
    expect(documented['merge-method']).toBe(`\`${resolveTide({}, '').merge_method}\``)
    expect(declared.config).toBe('')
    expect(documented.config).toBe('—')
  })

  it('shows a caller example that passes only declared inputs and secrets', () => {
    const job = callerExample().jobs.prow
    expect(job.uses).toBe(`cncf/prow-github-actions/${reusableWorkflowPath}@v${JSON.parse(read('package.json')).version}`)
    for (const name of Object.keys(job.with ?? {})) {
      expect(workflowCall.inputs, `with: ${name}`).toHaveProperty(name)
    }
    const passed = Object.keys((job as Mapping).secrets as Mapping)
    expect(passed.sort()).toEqual(Object.keys(workflowCall.secrets).sort())
  })
})

describe(`${doc} "What you get with zero config" agrees with the source`, () => {
  const header = lines.findIndex(line => line.startsWith('Feature | '))
  const body = lines.slice(header + 2)
  const rows = body.slice(0, body.findIndex(line => line.trim() === ''))

  it('finds the table', () => {
    expect(header).toBeGreaterThan(-1)
    expect(rows.length).toBeGreaterThan(0)
  })

  it('names only commands the workflow enables by default', () => {
    const row = rows.find(line => line.startsWith('Every built-in `/command`'))
    expect(row).toBeDefined()
    const names = /: ([a-z, -]+), and the label commands/.exec(row!)
    expect(names, 'no comma-separated command list').not.toBeNull()
    const enabled = String((workflowCall.inputs['prow-commands'] as Mapping).default).split(/\s+/)
    for (const name of names![1].split(', ')) {
      expect(enabled, `/${name}`).toContain(`/${name}`)
    }
  })

  it('lists exactly the labels label-sync creates with no prow.yaml', () => {
    const row = rows.find(line => line.startsWith('`label-sync` creating '))
    expect(row).toBeDefined()
    const quoted = [...row!.split(' | ')[0].matchAll(/`([^`]+)`/g)].map(m => m[1]).slice(1)
    const literals = quoted.filter(name => !name.endsWith('/*'))
    const prefixes = quoted.filter(name => name.endsWith('/*')).map(name => name.slice(0, -1))
    const desired = desiredLabels(zeroConfig).map(label => label.name)

    for (const name of literals) {
      expect(desired, `doc lists ${name}`).toContain(name)
    }
    for (const prefix of prefixes) {
      expect(desired.some(name => name.startsWith(prefix)), `doc lists ${prefix}*`).toBe(true)
    }
    for (const name of desired) {
      expect(literals.includes(name) || prefixes.some(prefix => name.startsWith(prefix)), `label-sync creates ${name}`).toBe(true)
    }
  })
})
