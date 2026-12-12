import { describe, expect, it } from 'vitest'

import { hasCommand } from '../../src/utils/command'

// a template may list the available commands as a hint inside an HTML comment,
// which the rendered body does not show
describe('a command inside an HTML comment', () => {
  it('does not count when the comment is on one line', () => {
    expect(hasCommand('/kind', '<!-- /kind bug -->')).toBe(false)
    expect(hasCommand('/kind', 'text <!-- /kind bug -->')).toBe(false)
  })

  it('does not count when the comment spans several lines', () => {
    expect(hasCommand('/kind', '<!--\n/kind bug\n-->')).toBe(false)
    expect(hasCommand('/kind', '<!--\nThe available commands are:\n  /kind bug\n  /lgtm\n-->')).toBe(false)
  })

  it('does not count when a second comment hides it', () => {
    expect(hasCommand('/kind', '<!-- hint -->\n<!--\n/kind bug\n-->')).toBe(false)
  })

  it('counts a command on a line that also carries a closed comment', () => {
    expect(hasCommand('/kind', '/kind bug <!-- the only kind worth having -->')).toBe(true)
  })

  it('counts a command after a comment closes', () => {
    expect(hasCommand('/kind', '<!-- a note -->\n/kind bug')).toBe(true)
    expect(hasCommand('/kind', '<!--\na note\n-->\n/kind bug')).toBe(true)
  })

  it('keeps the line breaks of a hidden comment, so neighbouring lines stay separate', () => {
    expect(hasCommand('/lgtm', '/lgtm <!--\n/kind bug\n-->')).toBe(true)
    expect(hasCommand('/kind', 'a <!--\n-->\n/kind bug')).toBe(true)
  })

  it('does not strip an opener without its closer: without a `-->` it is literal text', () => {
    expect(hasCommand('/kind', '<!--\n/kind bug')).toBe(true)
  })
})
