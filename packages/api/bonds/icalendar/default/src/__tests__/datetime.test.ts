import { describe, expect, it } from 'vitest'

import {
  daysInMonth,
  formatDate,
  formatDuration,
  formatOffset,
  formatUtc,
  formatWall,
  isKnownTimezone,
  isoDate,
  isoWall,
  offsetInZone,
  parseDuration,
  parseICalDate,
  parseICalDateTime,
  parseInputTime,
  parseOffset,
  utcMs,
  wallInZone,
  zonedToInstant,
} from '../datetime.js'

const wall = (
  iso: string,
): { year: number; month: number; day: number; hour: number; minute: number; second: number } => {
  const [date, time = '00:00:00'] = iso.split('T') as [string, string?]
  const [year, month, day] = date.split('-').map(Number) as [number, number, number]
  const [hour, minute, second] = time.split(':').map(Number) as [number, number, number]
  return { year, month, day, hour, minute, second }
}

describe('parseInputTime', () => {
  it.each([
    ['2026-05-01', { kind: 'date', date: { year: 2026, month: 5, day: 1 } }],
    ['20260501', { kind: 'date', date: { year: 2026, month: 5, day: 1 } }],
    ['2026-05-01T10:00', { kind: 'wall', wall: wall('2026-05-01T10:00:00') }],
    ['2026-05-01 10:00:05', { kind: 'wall', wall: wall('2026-05-01T10:00:05') }],
    ['20260501T100000', { kind: 'wall', wall: wall('2026-05-01T10:00:00') }],
    ['2026-05-01T10:00:00Z', { kind: 'instant', ms: Date.UTC(2026, 4, 1, 10) }],
    ['2026-05-01T10:00:00.789z', { kind: 'instant', ms: Date.UTC(2026, 4, 1, 10) }],
    ['2026-05-01T10:00:00+02:00', { kind: 'instant', ms: Date.UTC(2026, 4, 1, 8) }],
    ['2026-05-01T10:00:00-0530', { kind: 'instant', ms: Date.UTC(2026, 4, 1, 15, 30) }],
    ['2026-05-01T10:00+05', { kind: 'instant', ms: Date.UTC(2026, 4, 1, 5) }],
    ['20260501T100000Z', { kind: 'instant', ms: Date.UTC(2026, 4, 1, 10) }],
    ['  2026-05-01  ', { kind: 'date', date: { year: 2026, month: 5, day: 1 } }],
  ])('parses %j', (input, expected) => {
    expect(parseInputTime(input)).toEqual(expected)
  })

  it.each([
    '2026-02-29',
    '2026-02-30',
    '2026-13-01',
    '2026-00-10',
    '2026-05-01T24:00',
    '2026-05-01T10:60',
    '2026-05-01T10:00:60',
    '2026-05-01T10:00:00+24:00',
    'May 1, 2026',
    '1714557600000',
    '',
  ])('rejects %j', (input) => {
    expect(parseInputTime(input)).toBeUndefined()
  })
})

describe('iCalendar value parsing', () => {
  it('reads DATE-TIME values, UTC or local, case-insensitively', () => {
    expect(parseICalDateTime('20260501T100000Z')).toEqual({
      wall: wall('2026-05-01T10:00:00'),
      utc: true,
    })
    expect(parseICalDateTime('20260501t100000')).toEqual({
      wall: wall('2026-05-01T10:00:00'),
      utc: false,
    })
  })

  it('reads a leap second as :59', () => {
    expect(parseICalDateTime('20161231T235960Z')?.wall.second).toBe(59)
  })

  it('rejects malformed DATE-TIME and DATE values', () => {
    expect(parseICalDateTime('20260501')).toBeUndefined()
    expect(parseICalDateTime('20260231T100000')).toBeUndefined()
    expect(parseICalDate('20260431')).toBeUndefined()
    expect(parseICalDate('2026-05-01')).toBeUndefined()
  })
})

describe('formatting', () => {
  it('writes DATE, local DATE-TIME and UTC DATE-TIME values', () => {
    expect(formatDate({ year: 2026, month: 5, day: 1 })).toBe('20260501')
    expect(formatWall(wall('2026-05-01T09:05:07'))).toBe('20260501T090507')
    expect(formatUtc(Date.UTC(2026, 4, 1, 9, 5, 7, 999))).toBe('20260501T090507Z')
  })

  it('writes ISO strings', () => {
    expect(isoDate({ year: 2026, month: 5, day: 1 })).toBe('2026-05-01')
    expect(isoWall(wall('2026-05-01T09:05:07'))).toBe('2026-05-01T09:05:07')
  })

  it('pads years below 1000', () => {
    expect(formatDate({ year: 999, month: 1, day: 2 })).toBe('09990102')
  })
})

describe('calendar arithmetic', () => {
  it('knows month lengths, including Gregorian leap years', () => {
    expect(daysInMonth(2024, 2)).toBe(29)
    expect(daysInMonth(2026, 2)).toBe(28)
    expect(daysInMonth(2000, 2)).toBe(29)
    expect(daysInMonth(2100, 2)).toBe(28)
    expect(daysInMonth(2026, 4)).toBe(30)
    expect(daysInMonth(2026, 12)).toBe(31)
  })

  it('utcMs handles years 0–99 (Date.UTC maps them to 19xx)', () => {
    expect(new Date(utcMs(99, 3, 4)).getUTCFullYear()).toBe(99)
    expect(new Date(utcMs(1601, 1, 1, 2)).toISOString()).toBe('1601-01-01T02:00:00.000Z')
  })
})

describe('durations', () => {
  it.each([
    [0, 'PT0S'],
    [-0, 'PT0S'],
    [30, 'PT30S'],
    [900, 'PT15M'],
    [-900, '-PT15M'],
    [3600, 'PT1H'],
    [5400, 'PT1H30M'],
    [3630, 'PT1H0M30S'],
    [86_400, 'P1D'],
    [86_430, 'P1DT30S'],
    [90_061, 'P1DT1H1M1S'],
    [604_800, 'P1W'],
    [-1_209_600, '-P2W'],
    [691_200, 'P8D'],
  ])('formats %i seconds as %s (and parses it back)', (seconds, text) => {
    expect(formatDuration(seconds)).toBe(text)
    expect(parseDuration(text)).toBe(seconds === 0 ? 0 : seconds)
  })

  it.each([
    ['-P0DT0H10M0S', -600],
    ['+PT5M', 300],
    ['P1W2D', 777_600],
    ['pt15m', 900],
    [' -PT1H ', -3600],
  ])('parses %j leniently', (text, seconds) => {
    expect(parseDuration(text)).toBe(seconds)
  })

  it.each(['P', 'PT', '15M', 'P1H', 'PT1D', '-', 'P1.5D'])('rejects %j', (text) => {
    expect(parseDuration(text)).toBeUndefined()
  })
})

describe('UTC offsets', () => {
  it.each([
    [3600, '+0100'],
    [-16_200, '-0430'],
    [0, '+0000'],
    [19_828, '+053028'],
    [45_900, '+1245'],
  ])('formats %i as %s and parses it back', (seconds, text) => {
    expect(formatOffset(seconds)).toBe(text)
    expect(parseOffset(text)).toBe(seconds)
  })

  it('reads -0000 as 0 and rejects malformed offsets', () => {
    expect(parseOffset('-0000')).toBe(0)
    expect(parseOffset('0100')).toBeUndefined()
    expect(parseOffset('+1')).toBeUndefined()
  })
})

describe('time zones through Intl', () => {
  it('knows real zones only', () => {
    expect(isKnownTimezone('America/New_York')).toBe(true)
    expect(isKnownTimezone('Mars/Olympus_Mons')).toBe(false)
    expect(isKnownTimezone('Pacific Standard Time')).toBe(false)
  })

  it('reads wall times and offsets, including 45-minute zones', () => {
    expect(wallInZone(Date.UTC(2026, 6, 1, 12), 'America/New_York')).toEqual(
      wall('2026-07-01T08:00:00'),
    )
    expect(offsetInZone(Date.UTC(2026, 0, 1), 'Asia/Kathmandu')).toBe(20_700)
    expect(offsetInZone(Date.UTC(2026, 0, 1), 'Pacific/Chatham')).toBe(49_500)
    expect(offsetInZone(Date.UTC(2026, 0, 1), 'America/St_Johns')).toBe(-12_600)
  })

  it.each([
    ['plain time', 'America/New_York', '2026-07-01T08:00:00', '2026-07-01T12:00:00.000Z'],
    ['winter time', 'Europe/Berlin', '2026-01-15T09:00:00', '2026-01-15T08:00:00.000Z'],
    [
      'NY spring gap uses the offset before it',
      'America/New_York',
      '2026-03-08T02:30:00',
      '2026-03-08T07:30:00.000Z',
    ],
    [
      'NY repeated hour takes the first occurrence',
      'America/New_York',
      '2026-11-01T01:30:00',
      '2026-11-01T05:30:00.000Z',
    ],
    [
      'Berlin spring gap uses the offset before it',
      'Europe/Berlin',
      '2026-03-29T02:30:00',
      '2026-03-29T01:30:00.000Z',
    ],
    [
      'Berlin repeated hour takes the first occurrence',
      'Europe/Berlin',
      '2026-10-25T02:30:00',
      '2026-10-25T00:30:00.000Z',
    ],
    [
      'just after the NY gap',
      'America/New_York',
      '2026-03-08T03:00:00',
      '2026-03-08T07:00:00.000Z',
    ],
    [
      'the day of the NY change, later on',
      'America/New_York',
      '2026-03-08T10:00:00',
      '2026-03-08T14:00:00.000Z',
    ],
    [
      'Lord Howe half-hour DST',
      'Australia/Lord_Howe',
      '2026-01-10T12:00:00',
      '2026-01-10T01:00:00.000Z',
    ],
  ])('converts wall time to an instant: %s', (_label, tz, local, expected) => {
    expect(new Date(zonedToInstant(wall(local), tz)).toISOString()).toBe(expected)
  })
})
