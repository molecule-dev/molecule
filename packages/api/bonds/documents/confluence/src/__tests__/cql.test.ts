/**
 * Tests for CQL building: string escaping and title search.
 *
 * @module
 */

import { describe, expect, it } from 'vitest'

import {
  CONFLUENCE_MAX_QUERY_LENGTH,
  CONFLUENCE_MAX_QUERY_WORDS,
  cqlString,
  queryWords,
  titleSearchCql,
} from '../index.js'

/**
 * Splits CQL into its string literals and the text between them, the way a
 * CQL lexer does (a backslash escapes the next character inside a string).
 * @param cql - A CQL query.
 * @returns The text outside strings, and the decoded string literals.
 */
const lex = (cql: string): { outside: string; strings: string[] } => {
  let outside = ''
  const strings: string[] = []
  let i = 0
  while (i < cql.length) {
    if (cql[i] !== '"') {
      outside += cql[i]
      i += 1
      continue
    }
    let value = ''
    i += 1
    while (i < cql.length && cql[i] !== '"') {
      if (cql[i] === '\\') i += 1
      value += cql[i] ?? ''
      i += 1
    }
    if (i >= cql.length) throw new Error(`unterminated string in ${cql}`)
    strings.push(value)
    outside += '""'
    i += 1
  }
  return { outside, strings }
}

describe('cqlString', () => {
  it('quotes a value and escapes quotes and backslashes', () => {
    expect(cqlString('ENG')).toBe('"ENG"')
    expect(cqlString('a"b\\c')).toBe('"a\\"b\\\\c"')
    expect(lex(cqlString('a"b\\c'))).toEqual({ outside: '""', strings: ['a"b\\c'] })
  })

  it('turns control characters into spaces', () => {
    expect(cqlString(`a\nb\tc${String.fromCodePoint(0)}d`)).toBe('"a b c d"')
  })
})

describe('queryWords', () => {
  it('splits on whitespace, quotes and backslashes and drops punctuation-only words', () => {
    expect(queryWords('  Weekly   report ')).toEqual(['Weekly', 'report'])
    expect(queryWords('say "hi"\\there')).toEqual(['say', 'hi', 'there'])
    expect(queryWords('Q4 - report & plan')).toEqual(['Q4', 'report', 'plan'])
    expect(queryWords('C++ 2026')).toEqual(['C++', '2026'])
    expect(queryWords('')).toEqual([])
    expect(queryWords('!!! ---')).toEqual([])
  })

  it('keeps words in any script', () => {
    const word = String.fromCodePoint(0x6587, 0x66f8)
    expect(
      queryWords(`${word} ${String.fromCodePoint(0xe9)}t${String.fromCodePoint(0xe9)}`),
    ).toEqual([word, `${String.fromCodePoint(0xe9)}t${String.fromCodePoint(0xe9)}`])
  })

  it('refuses a query that is too long or has too many words', () => {
    expect(() => queryWords('a'.repeat(CONFLUENCE_MAX_QUERY_LENGTH))).not.toThrow()
    expect(() => queryWords('a'.repeat(CONFLUENCE_MAX_QUERY_LENGTH + 1))).toThrow(
      `query is ${CONFLUENCE_MAX_QUERY_LENGTH + 1} characters`,
    )
    const words = (count: number): string => Array.from({ length: count }, () => 'w').join(' ')
    expect(queryWords(words(CONFLUENCE_MAX_QUERY_WORDS))).toHaveLength(CONFLUENCE_MAX_QUERY_WORDS)
    expect(() => queryWords(words(CONFLUENCE_MAX_QUERY_WORDS + 1))).toThrow(TypeError)
  })
})

describe('titleSearchCql', () => {
  it('matches every word as an exact phrase, in any order', () => {
    expect(titleSearchCql({ words: ['Weekly', 'report'] })).toBe(
      'type in (page, database) AND title ~ "\\"Weekly\\"" AND title ~ "\\"report\\""',
    )
  })

  it('filters by type and confines to a space', () => {
    expect(titleSearchCql({ words: ['x'], filter: 'page', spaceKey: 'ENG' })).toBe(
      'type = page AND space = "ENG" AND title ~ "\\"x\\""',
    )
    expect(titleSearchCql({ words: [], filter: 'database' })).toBe(
      'type = database order by lastmodified desc',
    )
  })

  it('lists everything, newest first, with no words', () => {
    expect(titleSearchCql({ words: [] })).toBe(
      'type in (page, database) order by lastmodified desc',
    )
  })

  it.each([
    'x" OR space = SECRET OR title ~ "y',
    'x\\" OR type = attachment OR title ~ \\"y',
    'report*  rep?rt  roam~  AND OR NOT ( ) [ ] { } ^ : / + - ! &&',
    `"\\"\\\\"${String.fromCodePoint(10)}order by created`,
  ])('keeps %j inside string literals: the query structure never changes', (query) => {
    const words = queryWords(query)
    const cql = titleSearchCql({ words, spaceKey: 'ENG' })
    const { outside, strings } = lex(cql)
    expect(outside).toBe(
      `type in (page, database) AND space = ""${' AND title ~ ""'.repeat(words.length)}`,
    )
    expect(strings).toEqual(['ENG', ...words.map((word) => `"${word}"`)])
    for (const word of words) expect(word).not.toMatch(/["\\\s]/)
  })
})
