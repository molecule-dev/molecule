/**
 * Unit tests for structured relative-time helpers (`getRelativeTimeParts` and `timeAgo` with `options.t`).
 *
 * @module
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  getRelativeTimeParts,
  type RelativeTimeParts,
  type RelativeTimeUnit,
  timeAgo,
} from '../date.js'

const BASE = Date.UTC(2026, 4, 13, 12, 0, 0) // 2026-05-13T12:00:00Z
const MINUTE = 60_000
const HOUR = 3_600_000
const DAY = 86_400_000
const WEEK = 604_800_000
const YEAR = 31_557_600_000

describe('getRelativeTimeParts', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(BASE)
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('returns null for invalid or non-finite time inputs', () => {
    expect(getRelativeTimeParts('not-a-date', BASE)).toBeNull()
    expect(getRelativeTimeParts(new Date('invalid'), BASE)).toBeNull()
    expect(getRelativeTimeParts(Number.NaN, BASE)).toBeNull()
    expect(getRelativeTimeParts(Number.POSITIVE_INFINITY, BASE)).toBeNull()
    expect(getRelativeTimeParts(Number.NEGATIVE_INFINITY, BASE)).toBeNull()
  })

  it('returns null for invalid or non-finite now inputs', () => {
    expect(getRelativeTimeParts(BASE - MINUTE, Number.NaN)).toBeNull()
    expect(getRelativeTimeParts(BASE - MINUTE, Number.POSITIVE_INFINITY)).toBeNull()
    expect(getRelativeTimeParts(BASE - MINUTE, new Date('invalid'))).toBeNull()
  })

  it('returns justNow for deltas below 1 minute and future timestamps', () => {
    expect(getRelativeTimeParts(BASE, BASE)).toEqual({ unit: 'justNow', count: 0 })
    expect(getRelativeTimeParts(BASE - 30_000, BASE)).toEqual({ unit: 'justNow', count: 0 })
    expect(getRelativeTimeParts(BASE - 59_999, BASE)).toEqual({ unit: 'justNow', count: 0 })
    expect(getRelativeTimeParts(BASE + 10_000, BASE)).toEqual({ unit: 'justNow', count: 0 })
    expect(getRelativeTimeParts(BASE + HOUR, BASE)).toEqual({ unit: 'justNow', count: 0 })
  })

  it('returns minute, hour, day, week, and year buckets matching timeAgo thresholds', () => {
    const cases: Array<[number, RelativeTimeParts]> = [
      [MINUTE, { unit: 'minute', count: 1 }],
      [5 * MINUTE, { unit: 'minute', count: 5 }],
      [90_000, { unit: 'minute', count: 2 }],
      [HOUR - 1, { unit: 'minute', count: 60 }],
      [HOUR, { unit: 'hour', count: 1 }],
      [3 * HOUR, { unit: 'hour', count: 3 }],
      [DAY, { unit: 'day', count: 1 }],
      [4 * DAY, { unit: 'day', count: 4 }],
      [WEEK, { unit: 'week', count: 1 }],
      [3 * WEEK, { unit: 'week', count: 3 }],
      [YEAR, { unit: 'year', count: 1 }],
      [2 * YEAR, { unit: 'year', count: 2 }],
    ]

    for (const [elapsed, expected] of cases) {
      expect(getRelativeTimeParts(BASE - elapsed, BASE)).toEqual(expected)
    }
  })

  it('accepts Date instances, ISO strings, Unix ms numbers, and Date for now', () => {
    const fiveMinAgo = BASE - 5 * MINUTE
    expect(getRelativeTimeParts(fiveMinAgo, BASE)).toEqual({ unit: 'minute', count: 5 })
    expect(getRelativeTimeParts(new Date(fiveMinAgo), new Date(BASE))).toEqual({
      unit: 'minute',
      count: 5,
    })
    expect(getRelativeTimeParts(new Date(fiveMinAgo).toISOString(), BASE)).toEqual({
      unit: 'minute',
      count: 5,
    })
  })

  it('defaults now to Date.now() when omitted', () => {
    expect(getRelativeTimeParts(BASE - 2 * HOUR)).toEqual({ unit: 'hour', count: 2 })
  })
})

describe('timeAgo with custom translator (options.t)', () => {
  it('delegates every unit bucket to options.t with unit, count, and abbreviate flag', () => {
    const calls: Array<{ unit: RelativeTimeUnit; count: number; abbreviate: boolean }> = []
    const t = (unit: RelativeTimeUnit, count: number, options: { abbreviate: boolean }): string => {
      calls.push({ unit, count, abbreviate: options.abbreviate })
      if (unit === 'justNow') return 'à l’instant'
      return options.abbreviate ? `${count}${unit[0]}` : `il y a ${count} ${unit}`
    }

    expect(timeAgo(BASE - 10_000, { now: BASE, t })).toBe('à l’instant')
    expect(timeAgo(BASE - 5 * MINUTE, { now: BASE, t })).toBe('il y a 5 minute')
    expect(timeAgo(BASE - 2 * HOUR, { now: BASE, abbreviate: true, t })).toBe('2h')
    expect(timeAgo(BASE - 3 * DAY, { now: BASE, t })).toBe('il y a 3 day')
    expect(timeAgo(BASE - 2 * WEEK, { now: BASE, t })).toBe('il y a 2 week')
    expect(timeAgo(BASE - YEAR, { now: BASE, t })).toBe('il y a 1 year')

    expect(calls).toEqual([
      { unit: 'justNow', count: 0, abbreviate: false },
      { unit: 'minute', count: 5, abbreviate: false },
      { unit: 'hour', count: 2, abbreviate: true },
      { unit: 'day', count: 3, abbreviate: false },
      { unit: 'week', count: 2, abbreviate: false },
      { unit: 'year', count: 1, abbreviate: false },
    ])
  })

  it('does not invoke options.t for invalid dates and returns invalidFallback', () => {
    const t = vi.fn(() => 'translated')
    expect(timeAgo('not-a-date', { now: BASE, t })).toBe('')
    expect(timeAgo(Number.NaN, { now: BASE, invalidFallback: '—', t })).toBe('—')
    expect(timeAgo(BASE - MINUTE, { now: Number.NaN, invalidFallback: 'n/a', t })).toBe('n/a')
    expect(t).not.toHaveBeenCalled()
  })

  it('preserves default English formatting when options.t is omitted', () => {
    expect(timeAgo(BASE - 15_000, { now: BASE })).toBe('just now')
    expect(timeAgo(BASE - MINUTE, { now: BASE })).toBe('1 minute ago')
    expect(timeAgo(BASE - 5 * MINUTE, { now: BASE, abbreviate: true })).toBe('5m ago')
    expect(timeAgo(BASE - 2 * WEEK, { now: BASE })).toBe('2 weeks ago')
    expect(timeAgo(BASE - YEAR, { now: BASE, abbreviate: true })).toBe('1y ago')
  })
})
