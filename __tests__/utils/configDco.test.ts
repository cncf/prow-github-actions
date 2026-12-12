import { describe, expect, it, vi } from 'vitest'

import { defaultTideMissingLabels, mergeProwConfig, parseProwConfig, resolveTide } from '../../src/utils/config'

function parsed(yaml: string) {
  return parseProwConfig('prow.yaml', yaml)
}

describe('the dco section', () => {
  it('is a reserved top level key that no longer logs as unknown', () => {
    const debug = vi.spyOn(console, 'log')
    const result = parsed('dco: {}\n')

    expect(result).toEqual({ dco: {} })
    expect(debug).not.toHaveBeenCalledWith(expect.stringContaining('unknown top level keys'))
    debug.mockRestore()
  })

  it('keeps every field it declares and drops the absent ones', () => {
    expect(parsed(`dco:
  skip_dco_check_for_members: true
  trusted_apps: [dependabot]
`)).toEqual({ dco: { skip_dco_check_for_members: true, trusted_apps: ['dependabot'] } })
  })

  it('is part of the new form even without a labels mapping', () => {
    expect(parsed('dco:\n  contributing_path: docs/contributing.md\n')).toEqual({ dco: { contributing_path: 'docs/contributing.md' } })
  })

  it.each([
    ['a list', 'dco: []\n', 'dco must be a mapping'],
    ['a string', 'dco: nope\n', 'dco must be a mapping'],
    ['a non boolean member skip', 'dco:\n  skip_dco_check_for_members: \'true\'\n', 'dco.skip_dco_check_for_members must be a boolean'],
    ['a non boolean collaborator skip', 'dco:\n  skip_dco_check_for_collaborators: 1\n', 'dco.skip_dco_check_for_collaborators must be a boolean'],
    ['a non string trusted org', 'dco:\n  trusted_org: 5\n', 'dco.trusted_org must be a string'],
    ['an empty contributing path', 'dco:\n  contributing_path: \'\'\n', 'dco.contributing_path must be a non-empty string'],
    ['a non string contributing path', 'dco:\n  contributing_path: 5\n', 'dco.contributing_path must be a non-empty string'],
    ['trusted apps that are not a list', 'dco:\n  trusted_apps: dependabot\n', 'dco.trusted_apps must be a list of app names'],
    ['a trusted app named by the empty string', 'dco:\n  trusted_apps: [\'\']\n', 'dco.trusted_apps must be a list of app names'],
  ])('refuses %s', (_, yaml, message) => {
    expect(() => parsed(yaml)).toThrow(message)
  })
})

describe('merging the dco section', () => {
  it('shallow merges a repository section over the organization one', () => {
    const merged = mergeProwConfig(
      { dco: { skip_dco_check_for_members: true, trusted_apps: ['dependabot'] } },
      { dco: { contributing_path: 'docs/contributing.md' } },
    )

    expect(merged.dco).toEqual({ skip_dco_check_for_members: true, trusted_apps: ['dependabot'], contributing_path: 'docs/contributing.md' })
  })

  it('keeps the organization section when the repository has none', () => {
    expect(mergeProwConfig({ dco: { trusted_org: 'elsewhere' } }, {}).dco).toEqual({ trusted_org: 'elsewhere' })
  })

  it('omits the section when no tier declares it, which keeps the check opt-in', () => {
    expect(mergeProwConfig({}, {})).not.toHaveProperty('dco')
  })
})

describe('resolveTide and the dco label', () => {
  it('adds the blocking label to the default list when dco is configured', () => {
    expect(resolveTide({}, '', { dcoConfigured: true }).missing_labels).toEqual([...defaultTideMissingLabels, 'dco-signoff: no'])
  })

  it('leaves the default list alone when dco is not configured', () => {
    expect(resolveTide({}, '').missing_labels).toEqual(defaultTideMissingLabels)
    expect(resolveTide({}, '', { dcoConfigured: false }).missing_labels).toEqual(defaultTideMissingLabels)
  })

  it('does not add the label to a configured list, which replaces the defaults', () => {
    expect(resolveTide({ missing_labels: ['needs-rebase'] }, '', { dcoConfigured: true }).missing_labels).toEqual(['needs-rebase'])
  })
})
