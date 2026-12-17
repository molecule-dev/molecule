/**
 * Tests for `findCodeRanges()`: the exact fenced-block and inline-code ranges.
 *
 * @module
 */

import { describe, expect, it } from 'vitest'

import { findCodeRanges } from '../code-ranges.js'

/** The text of each range, for readable assertions. */
const codeOf = (text: string): string[] =>
  findCodeRanges(text).map((range) => text.slice(range.start, range.end))

describe('findCodeRanges', () => {
  it('finds nothing in text without code', () => {
    expect(findCodeRanges('')).toEqual([])
    expect(findCodeRanges('plain @text\n\nmore')).toEqual([])
  })

  it('finds inline code spans, including multi-backtick ones', () => {
    expect(codeOf('a `b` c ``d ` e`` f')).toEqual(['`b`', '``d ` e``'])
  })

  it('lets an inline span cross a single line break but not a blank line', () => {
    expect(codeOf('a `b\nc` d')).toEqual(['`b\nc`'])
    expect(codeOf('a `b\n\nc` d')).toEqual([])
    expect(codeOf('a `b\n \t\nc` d')).toEqual([])
  })

  it('treats a run with no closer of its length as literal', () => {
    expect(codeOf('``a` b')).toEqual([])
    expect(codeOf('``a` b`')).toEqual(['` b`'])
  })

  it('starts a span after a backslash-escaped backtick', () => {
    expect(codeOf('\\`a` b`')).toEqual(['` b`'])
    expect(codeOf('\\\\`a`')).toEqual(['`a`'])
  })

  it('covers a fenced block from its opening line to the end of its closing line', () => {
    const text = 'x\n```js\ncode\n```\ny'
    expect(codeOf(text)).toEqual(['```js\ncode\n```'])
  })

  it('runs an unclosed fence to the end of the text', () => {
    expect(codeOf('x\n~~~\ncode\nmore')).toEqual(['~~~\ncode\nmore'])
  })

  it('closes only with the same character, at least as many, and nothing after', () => {
    expect(codeOf('````\na\n```\n~~~~\n`````\nb')).toEqual(['````\na\n```\n~~~~\n`````'])
    expect(codeOf('```\na\n``` x\n```')).toEqual(['```\na\n``` x\n```'])
  })

  it('returns fenced blocks and inline spans sorted and non-overlapping', () => {
    const text = '`a`\n```\n`b`\n```\n`c`'
    expect(codeOf(text)).toEqual(['`a`', '```\n`b`\n```', '`c`'])
    const ranges = findCodeRanges(text)
    for (let i = 1; i < ranges.length; i++) {
      expect(ranges[i].start).toBeGreaterThanOrEqual(ranges[i - 1].end)
    }
  })
})
