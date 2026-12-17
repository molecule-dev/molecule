/**
 * Tests for the shared value helpers: Xero ids and date formats.
 *
 * @module
 */

import { describe, expect, it } from 'vitest'

import { isCalendarDate, isGuid, xeroDate } from '../values.js'

describe('isGuid', () => {
  it.each([
    ['a lower-case GUID', 'a3675fc4-f8dd-4f03-ba5b-f1870566bcd7', true],
    ['an upper-case GUID', 'A3675FC4-F8DD-4F03-BA5B-F1870566BCD7', true],
    ['a GUID in braces', '{a3675fc4-f8dd-4f03-ba5b-f1870566bcd7}', false],
    ['a GUID without dashes', 'a3675fc4f8dd4f03ba5bf1870566bcd7', false],
    ['an invoice number', 'INV-0042', false],
    ['a number', 42, false],
  ])('%s → %s', (_label, value, expected) => {
    expect(isGuid(value)).toBe(expected)
  })
})

describe('isCalendarDate', () => {
  it.each([
    ['2026-12-31', true],
    ['2028-02-29', true],
    ['2026-02-29', false],
    ['2026-13-01', false],
    ['2026-12-31T00:00:00', false],
    ['31/12/2026', false],
    ['', false],
  ])('%j → %s', (value, expected) => {
    expect(isCalendarDate(value)).toBe(expected)
  })

  it('rejects a non-string', () => {
    expect(isCalendarDate(new Date('2026-12-31'))).toBe(false)
  })
})

describe('xeroDate', () => {
  it('prefers the date string twin', () => {
    expect(xeroDate('2026-12-17T00:00:00', '/Date(0+0000)/')).toBe('2026-12-17')
  })

  it('accepts a plain YYYY-MM-DD in either field', () => {
    expect(xeroDate('2026-12-17', undefined)).toBe('2026-12-17')
    expect(xeroDate(undefined, '2026-12-17')).toBe('2026-12-17')
  })

  it.each([
    ['UTC midnight', '/Date(1797465600000+0000)/', '2026-12-17'],
    ['no offset', '/Date(1797465600000)/', '2026-12-17'],
    ['a positive offset that crosses midnight', '/Date(1797422400000+1300)/', '2026-12-17'],
    ['a negative offset that crosses midnight', '/Date(1797469200000-0500)/', '2026-12-16'],
  ])('reads the legacy form with %s', (_label, value, expected) => {
    expect(xeroDate(undefined, value)).toBe(expected)
  })

  it.each([
    ['nothing', undefined, undefined],
    ['unreadable strings', 'yesterday', '/Date(abc)/'],
    ['non-strings', 20261217, 1797465600000],
  ])('returns undefined for %s', (_label, dateString, msDate) => {
    expect(xeroDate(dateString, msDate)).toBeUndefined()
  })
})
