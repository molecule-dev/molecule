/**
 * Tests for the value helpers: ids, typed ids, dates, control characters and money rounding.
 *
 * @module
 */

import { describe, expect, it } from 'vitest'

import {
  hasControlCharacter,
  isCalendarDate,
  isQuickBooksId,
  parseTypedId,
  refValueOf,
  roundToCents,
  typedId,
} from '../values.js'

describe('isQuickBooksId', () => {
  it.each(['1', '58', '9341453050298765', '0'.repeat(32)])('accepts %s', (value) => {
    expect(isQuickBooksId(value)).toBe(true)
  })

  it.each([
    ['an empty string', ''],
    ['33 digits', '1'.repeat(33)],
    ['a negative number', '-1'],
    ['a decimal', '1.5'],
    ['a quote', "1' OR '1'='1"],
    ['a space', '1 2'],
    ['a trailing newline', '58\n'],
    ['Arabic-Indic digits', String.fromCodePoint(0x661, 0x662)],
    ['a GUID', 'd4956132-ed94-4dd7-9eaa-aa22dfdf06f2'],
    ['a number', 58],
    ['undefined', undefined],
  ])('rejects %s', (_label, value) => {
    expect(isQuickBooksId(value)).toBe(false)
  })
})

describe('typed ids', () => {
  it('names the record kind', () => {
    expect(typedId('customer', '58')).toBe('customer:58')
    expect(typedId('bill', '57')).toBe('bill:57')
  })

  it('splits an id of an accepted kind', () => {
    expect(parseTypedId('vendor:12', ['customer', 'vendor'])).toEqual({ kind: 'vendor', id: '12' })
  })

  it.each([
    ['a bare QuickBooks id', '58'],
    ['a kind not accepted here', 'invoice:129'],
    ['an unknown kind', 'employee:3'],
    ['an upper-case kind', 'Customer:58'],
    ['a non-digit id', 'customer:abc'],
    ['an injected id', "customer:58' OR Id > '0"],
    ['an empty id', 'customer:'],
    ['a doubled separator', 'customer::58'],
    ['a non-string', 58],
  ])('rejects %s', (_label, value) => {
    expect(parseTypedId(value, ['customer', 'vendor'])).toBeUndefined()
  })
})

describe('refValueOf', () => {
  it("reads a reference's value", () => {
    expect(refValueOf({ CustomerRef: { value: '58', name: 'Ada' } }, 'CustomerRef')).toBe('58')
  })

  it('returns undefined for a missing or empty reference', () => {
    expect(refValueOf({}, 'CustomerRef')).toBeUndefined()
    expect(refValueOf({ CustomerRef: { value: '' } }, 'CustomerRef')).toBeUndefined()
    expect(refValueOf(undefined, 'CustomerRef')).toBeUndefined()
  })
})

describe('isCalendarDate', () => {
  it('accepts a real YYYY-MM-DD date, leap days included', () => {
    expect(isCalendarDate('2026-12-31')).toBe(true)
    expect(isCalendarDate('2028-02-29')).toBe(true)
  })

  it.each(['2026-02-30', '2026-13-01', '2026-1-01', '2026-12-31T00:00:00', '31/12/2026', ''])(
    'rejects %s',
    (value) => {
      expect(isCalendarDate(value)).toBe(false)
    },
  )
})

describe('hasControlCharacter', () => {
  it.each(['a\nb', 'a\tb', 'a\rb', 'a\u0000b', 'a\u007fb', '\u001b[31m'])(
    'finds one in %j',
    (value) => {
      expect(hasControlCharacter(value)).toBe(true)
    },
  )

  it('passes ordinary text, accents and emoji', () => {
    expect(hasControlCharacter("O'Brien & Søn — Café 🚀")).toBe(false)
  })
})

describe('roundToCents', () => {
  it.each([
    [1.005, 1.01],
    [0.1 * 3, 0.3],
    [49.95, 49.95],
    [12.3456 * 3, 37.04],
    [2.675, 2.68],
    [1e-7, 0],
    [-1.005, -1.01],
    [123456789.125, 123456789.13],
  ])('rounds %d to %d', (value, expected) => {
    expect(roundToCents(value)).toBe(expected)
  })

  it('never returns negative zero', () => {
    expect(Object.is(roundToCents(-0.001), 0)).toBe(true)
  })
})
