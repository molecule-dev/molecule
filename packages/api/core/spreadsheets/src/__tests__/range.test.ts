/**
 * Tests for the A1 range helper.
 *
 * @module
 */

import { describe, expect, it } from 'vitest'

import { a1Range } from '../range.js'

describe('a1Range', () => {
  it('quotes a plain title and joins the cells with !', () => {
    expect(a1Range('Orders', 'A1:D10')).toBe("'Orders'!A1:D10")
  })

  it('quotes titles with spaces and punctuation', () => {
    expect(a1Range('Sales Q1', 'A1:C10')).toBe("'Sales Q1'!A1:C10")
    expect(a1Range('2026/12 - export!', 'A:A')).toBe("'2026/12 - export!'!A:A")
  })

  it('doubles apostrophes inside the title', () => {
    expect(a1Range("Ada's sheet", 'B:B')).toBe("'Ada''s sheet'!B:B")
    expect(a1Range("''", 'A1')).toBe("''''''!A1")
  })

  it('quotes a title that looks like a cell reference', () => {
    expect(a1Range('Q1', 'A1')).toBe("'Q1'!A1")
  })

  it('returns the quoted title alone for the whole sheet', () => {
    expect(a1Range('Orders')).toBe("'Orders'")
  })

  it('passes whole-column, whole-row and open-ended cell parts through', () => {
    expect(a1Range('Orders', 'A:D')).toBe("'Orders'!A:D")
    expect(a1Range('Orders', '2:5')).toBe("'Orders'!2:5")
    expect(a1Range('Orders', 'A2:D')).toBe("'Orders'!A2:D")
  })

  it('rejects an empty or non-string title', () => {
    expect(() => a1Range('')).toThrow(TypeError)
    expect(() => a1Range(undefined as unknown as string)).toThrow(/sheetTitle/)
  })

  it('rejects empty cells or cells with whitespace', () => {
    expect(() => a1Range('Orders', '')).toThrow(TypeError)
    expect(() => a1Range('Orders', 'A1 : B2')).toThrow(/cells must be a cell range/)
    expect(() => a1Range('Orders', 42 as unknown as string)).toThrow(TypeError)
  })

  it('rejects cells that already name a sheet, naming the fix', () => {
    expect(() => a1Range('Orders', 'Orders!A1:B2')).toThrow(
      /pass the title as the first argument and only the cells/,
    )
  })
})
