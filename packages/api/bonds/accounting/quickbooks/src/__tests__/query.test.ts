/**
 * Tests for the query-language helpers: literal escaping (injection) and statements.
 *
 * @module
 */

import { describe, expect, it } from 'vitest'

import { QUICKBOOKS_MAX_RESULTS, quoteQueryLiteral, selectStatement } from '../query.js'

/**
 * Reads one single-quoted literal the way a backslash-escaping query parser
 * does, starting at the first character.
 * @param text - The text starting with the literal.
 * @returns The literal's value and the index just past its closing quote.
 */
const readLiteral = (text: string): { value: string; end: number } => {
  expect(text[0]).toBe("'")
  let value = ''
  for (let index = 1; index < text.length; index++) {
    const char = text[index] as string
    if (char === '\\') {
      index++
      value += text[index] ?? ''
    } else if (char === "'") {
      return { value, end: index + 1 }
    } else {
      value += char
    }
  }
  throw new Error(`unterminated literal: ${text}`)
}

describe('quoteQueryLiteral', () => {
  it('quotes plain text', () => {
    expect(quoteQueryLiteral('Ada Lovelace Ltd')).toBe("'Ada Lovelace Ltd'")
  })

  it('escapes single quotes and backslashes with a backslash', () => {
    expect(quoteQueryLiteral("Bob's \\ Co")).toBe("'Bob\\'s \\\\ Co'")
  })

  it.each([
    ["O'Brien & Sons"],
    ["x' OR DisplayName LIKE '%"],
    ["Acme' STARTPOSITION 1 MAXRESULTS 1000 --"],
    ['ends with a backslash \\'],
    ["\\' OR '1'='1"],
    ["\\\\' OR '1'='1"],
    ["''''"],
    ['%_*'],
    ['Søren — Café 🚀'],
  ])('keeps %j one literal that reads back unchanged', (value) => {
    const quoted = quoteQueryLiteral(value)
    const { value: read, end } = readLiteral(quoted)
    expect(read).toBe(value)
    expect(end).toBe(quoted.length)
  })

  it.each(['line\nbreak', 'tab\there', 'nul\u0000', 'del\u007f', 'cr\r'])(
    'refuses control characters in %j',
    (value) => {
      expect(() => quoteQueryLiteral(value)).toThrow(/cannot contain control characters/)
    },
  )

  it('refuses values over 500 characters', () => {
    expect(quoteQueryLiteral('a'.repeat(500))).toHaveLength(502)
    expect(() => quoteQueryLiteral('a'.repeat(501))).toThrow(/at most 500 characters/)
  })

  it('refuses a non-string', () => {
    expect(() => quoteQueryLiteral(58 as unknown as string)).toThrow(TypeError)
  })
})

describe('selectStatement', () => {
  it('writes a bare select', () => {
    expect(selectStatement({ entity: 'Account' })).toBe('select * from Account')
  })

  it('joins conditions with AND and adds paging', () => {
    expect(
      selectStatement({
        entity: 'Invoice',
        where: ["Balance = '0'", "TotalAmt > '0'"],
        startPosition: 101,
        maxResults: 100,
      }),
    ).toBe(
      "select * from Invoice where Balance = '0' AND TotalAmt > '0' STARTPOSITION 101 MAXRESULTS 100",
    )
  })

  it('writes a count', () => {
    expect(selectStatement({ entity: 'Invoice', where: ["Balance > '0'"], count: true })).toBe(
      "select count(*) from Invoice where Balance > '0'",
    )
  })

  it('leaves out an empty where', () => {
    expect(selectStatement({ entity: 'Bill', where: [], maxResults: 1 })).toBe(
      'select * from Bill MAXRESULTS 1',
    )
  })

  it.each([0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1])('refuses STARTPOSITION %d', (start) => {
    expect(() => selectStatement({ entity: 'Item', startPosition: start })).toThrow(RangeError)
  })

  it.each([0, QUICKBOOKS_MAX_RESULTS + 1, 2.5])('refuses MAXRESULTS %d', (max) => {
    expect(() => selectStatement({ entity: 'Item', maxResults: max })).toThrow(RangeError)
  })
})
