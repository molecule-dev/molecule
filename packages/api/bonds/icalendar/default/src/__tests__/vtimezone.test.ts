/**
 * Tests for VTIMEZONE generation (from the runtime's IANA database) and
 * evaluation (of a file's own VTIMEZONE), checked against each other and
 * against `Intl`, plus Windows time-zone names (Outlook / Exchange).
 *
 * @module
 */

import { describe, expect, it } from 'vitest'

import { type ContentLine, parseContentLine } from '../content-line.js'
import { offsetInZone, utcMs } from '../datetime.js'
import { unfoldLines } from '../fold.js'
import { resolveZoneName } from '../timezones.js'
import { buildVTimezone } from '../vtimezone.js'
import { type CompiledZone, compileVTimezone } from '../vtimezone-eval.js'
import { WINDOWS_ZONES } from '../windows-zones.js'
import { componentLines, fixedProvider, loadFixture } from './helpers.js'

const HOUR_MS = 3_600_000

/**
 * Splits VTIMEZONE text (or a whole calendar) into its observances'
 * properties, the input `compileVTimezone()` takes.
 *
 * @param text - The text.
 * @param tzid - Read only the VTIMEZONE with this TZID (default: all).
 * @returns One property list per STANDARD / DAYLIGHT component.
 */
function observancesOf(text: string, tzid?: string): ContentLine[][] {
  const observances: ContentLine[][] = []
  let zone: string | undefined
  let current: ContentLine[] | undefined
  for (const line of unfoldLines(text)) {
    const parsed = parseContentLine(line)
    if (!parsed) continue
    if (parsed.name === 'TZID' && current === undefined) zone = parsed.value
    else if (
      parsed.name === 'BEGIN' &&
      (parsed.value === 'STANDARD' || parsed.value === 'DAYLIGHT')
    )
      current = []
    else if (
      parsed.name === 'END' &&
      (parsed.value === 'STANDARD' || parsed.value === 'DAYLIGHT')
    ) {
      if (current && (tzid === undefined || zone === tzid)) observances.push(current)
      current = undefined
    } else current?.push(parsed)
  }
  return observances
}

/**
 * Compiles VTIMEZONE text, failing the test when nothing is usable.
 *
 * @param text - The text.
 * @param tzid - Read only the VTIMEZONE with this TZID.
 * @returns The compiled zone.
 */
function compile(text: string, tzid?: string): CompiledZone {
  const zone = compileVTimezone(observancesOf(text, tzid))
  if (!zone) throw new Error('VTIMEZONE did not compile')
  return zone
}

/**
 * Compares a compiled zone with the runtime's offsets at every `stepMs` of
 * the given UTC years and at both sides of every transition (to the second).
 * Offsets hold for weeks between transitions, so a step of hours still finds
 * each one.
 *
 * @param zone - The compiled zone.
 * @param tz - IANA zone to compare with.
 * @param fromYear - First UTC year.
 * @param toYear - Last UTC year.
 * @param stepMs - Sampling step (default one hour).
 * @returns The number of transitions checked.
 */
function expectSameOffsets(
  zone: CompiledZone,
  tz: string,
  fromYear: number,
  toYear: number,
  stepMs = HOUR_MS,
): number {
  const problems: string[] = []
  const check = (ms: number): void => {
    const expected = offsetInZone(ms, tz)
    const actual = zone.offsetAt(ms)
    if (actual !== expected && problems.length < 5) {
      problems.push(`${new Date(ms).toISOString()}: got ${actual}, runtime has ${expected}`)
    }
  }
  let transitions = 0
  const end = utcMs(toYear + 1, 1, 1)
  let previous = offsetInZone(utcMs(fromYear, 1, 1), tz)
  for (let ms = utcMs(fromYear, 1, 1); ms < end; ms += stepMs) {
    const offset = offsetInZone(ms, tz)
    if (offset !== previous) {
      let low = ms - stepMs
      let high = ms
      while (high - low > 1000) {
        const mid = low + Math.floor((high - low) / 2000) * 1000
        if (offsetInZone(mid, tz) === previous) low = mid
        else high = mid
      }
      check(low)
      check(high)
      transitions++
    }
    check(ms)
    previous = offset
  }
  expect(problems).toEqual([])
  return transitions
}

const rruleLines = (lines: string[]): string[] => lines.filter((line) => line.startsWith('RRULE:'))

describe('buildVTimezone', () => {
  it('writes America/New_York as two yearly observances', () => {
    expect(buildVTimezone('America/New_York', [2025, 2026])).toEqual([
      'BEGIN:VTIMEZONE',
      'TZID:America/New_York',
      'X-LIC-LOCATION:America/New_York',
      'BEGIN:DAYLIGHT',
      'DTSTART:20250309T020000',
      'TZOFFSETFROM:-0500',
      'TZOFFSETTO:-0400',
      'TZNAME:EDT',
      'RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=2SU',
      'END:DAYLIGHT',
      'BEGIN:STANDARD',
      'DTSTART:20251102T020000',
      'TZOFFSETFROM:-0400',
      'TZOFFSETTO:-0500',
      'TZNAME:EST',
      'RRULE:FREQ=YEARLY;BYMONTH=11;BYDAY=1SU',
      'END:STANDARD',
      'END:VTIMEZONE',
    ])
  })

  it('writes Europe/Berlin with last-Sunday rules', () => {
    expect(buildVTimezone('Europe/Berlin', [2025, 2026])).toEqual([
      'BEGIN:VTIMEZONE',
      'TZID:Europe/Berlin',
      'X-LIC-LOCATION:Europe/Berlin',
      'BEGIN:DAYLIGHT',
      'DTSTART:20250330T020000',
      'TZOFFSETFROM:+0100',
      'TZOFFSETTO:+0200',
      'TZNAME:CEST',
      'RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=-1SU',
      'END:DAYLIGHT',
      'BEGIN:STANDARD',
      'DTSTART:20251026T030000',
      'TZOFFSETFROM:+0200',
      'TZOFFSETTO:+0100',
      'TZNAME:CET',
      'RRULE:FREQ=YEARLY;BYMONTH=10;BYDAY=-1SU',
      'END:STANDARD',
      'END:VTIMEZONE',
    ])
  })

  it('writes a zone without transitions as one STANDARD observance', () => {
    const lines = buildVTimezone('Asia/Tokyo', [2026])
    expect(lines.filter((line) => !line.startsWith('TZNAME:'))).toEqual([
      'BEGIN:VTIMEZONE',
      'TZID:Asia/Tokyo',
      'X-LIC-LOCATION:Asia/Tokyo',
      'BEGIN:STANDARD',
      'DTSTART:20260101T090000',
      'TZOFFSETFROM:+0900',
      'TZOFFSETTO:+0900',
      'END:STANDARD',
      'END:VTIMEZONE',
    ])
  })

  it('orders a southern-hemisphere zone by onset: standard time in April, daylight in October', () => {
    const lines = buildVTimezone('Australia/Sydney', [2026])
    expect(lines.filter((line) => /^(?:BEGIN|END):(?:STANDARD|DAYLIGHT)$/.test(line))).toEqual([
      'BEGIN:STANDARD',
      'END:STANDARD',
      'BEGIN:DAYLIGHT',
      'END:DAYLIGHT',
    ])
    expect(rruleLines(lines)).toEqual([
      'RRULE:FREQ=YEARLY;BYMONTH=4;BYDAY=1SU',
      'RRULE:FREQ=YEARLY;BYMONTH=10;BYDAY=1SU',
    ])
    expect(lines).toContain('TZOFFSETFROM:+1100')
    expect(lines).toContain('TZOFFSETTO:+1000')
  })

  it('writes sub-hour offsets', () => {
    expect(buildVTimezone('Asia/Kathmandu', [2026])).toContain('TZOFFSETTO:+0545')
    expect(buildVTimezone('America/St_Johns', [2026])).toContain('TZOFFSETTO:-0230')
    expect(buildVTimezone('Australia/Lord_Howe', [2026])).toContain('TZOFFSETTO:+1030')
  })

  it('lists every transition with RDATE when no single yearly rule fits', () => {
    const lines = buildVTimezone('Asia/Gaza', [2025, 2026])
    expect(rruleLines(lines)).toEqual([])
    expect(lines.some((line) => line.startsWith('RDATE:'))).toBe(true)
  })

  it('switches to RDATE when the rules changed during the covered years', () => {
    expect(rruleLines(buildVTimezone('America/New_York', [2006, 2007]))).toEqual([])
    expect(rruleLines(buildVTimezone('America/New_York', [2007, 2008]))).toHaveLength(2)
  })

  it('ignores the order and repeats of the covered years', () => {
    expect(buildVTimezone('Europe/London', [2026, 2025, 2026, 2025])).toEqual(
      buildVTimezone('Europe/London', [2025, 2026]),
    )
  })

  it('keeps every line within 75 octets', () => {
    for (const tz of ['America/North_Dakota/New_Salem', 'Asia/Gaza', 'Europe/Berlin']) {
      for (const line of buildVTimezone(tz, [2025, 2026])) {
        for (const physical of line.split('\r\n'))
          expect(Buffer.byteLength(physical, 'utf8')).toBeLessThanOrEqual(75)
      }
    }
  })
})

describe('generated VTIMEZONEs evaluate to the runtime offsets', () => {
  it.each([
    ['America/New_York', true],
    ['America/Los_Angeles', true],
    ['America/St_Johns', true],
    ['America/Santiago', true],
    ['America/Havana', true],
    ['Europe/Berlin', true],
    ['Europe/London', true],
    ['Europe/Dublin', true],
    ['Australia/Sydney', true],
    ['Australia/Lord_Howe', true],
    ['Pacific/Auckland', true],
    ['Pacific/Chatham', true],
    ['Antarctica/Troll', true],
    ['Asia/Gaza', true],
    ['Africa/Cairo', true],
    ['Africa/Casablanca', true],
    ['Asia/Kolkata', false],
    ['Asia/Kathmandu', false],
    ['Asia/Tokyo', false],
    ['America/Sao_Paulo', false],
    ['Pacific/Kiritimati', false],
  ])('%s', (tz, hasTransitions) => {
    const text = buildVTimezone(tz, [2025, 2026]).join('\r\n')
    const transitions = expectSameOffsets(compile(text), tz, 2025, 2026)
    expect(transitions > 0).toBe(hasTransitions)
  })

  it('stays right for the years a yearly rule is verified beyond the covered ones', () => {
    const text = buildVTimezone('Europe/Berlin', [2025, 2026]).join('\r\n')
    expect(rruleLines(text.split('\r\n'))).toHaveLength(2)
    expect(expectSameOffsets(compile(text), 'Europe/Berlin', 2027, 2033, 6 * HOUR_MS)).toBe(14)
  })

  it('covers each run of years separately when the covered years have gaps', () => {
    const text = buildVTimezone('Europe/Moscow', [2010, 2011, 2014, 2015]).join('\r\n')
    const zone = compile(text)
    expect(expectSameOffsets(zone, 'Europe/Moscow', 2010, 2011)).toBeGreaterThan(0)
    expect(expectSameOffsets(zone, 'Europe/Moscow', 2014, 2015)).toBe(1)
  })

  it('covers the 2007 change of the US rules', () => {
    const text = buildVTimezone('America/Chicago', [2006, 2007, 2008]).join('\r\n')
    expect(expectSameOffsets(compile(text), 'America/Chicago', 2006, 2008)).toBe(6)
  })

  it('covers every zone a generated calendar uses, over the years its events need', () => {
    const ics = fixedProvider.generate({
      events: [
        { uid: '1@x', summary: 'A', start: '2026-05-01T10:00:00', timezone: 'America/New_York' },
        { uid: '2@x', summary: 'B', start: '2031-11-02T01:30:00', timezone: 'America/New_York' },
        {
          uid: '3@x',
          summary: 'C',
          start: '2026-10-25T02:30:00',
          timezone: 'Europe/Berlin',
          rrule: 'FREQ=YEARLY',
        },
      ],
    })
    expect(
      expectSameOffsets(
        compile(ics, 'America/New_York'),
        'America/New_York',
        2025,
        2031,
        6 * HOUR_MS,
      ),
    ).toBe(14)
    expect(
      expectSameOffsets(compile(ics, 'Europe/Berlin'), 'Europe/Berlin', 2025, 2036, 6 * HOUR_MS),
    ).toBe(24)
  })
})

describe('compileVTimezone', () => {
  const zone = (...observances: string[][]): CompiledZone => {
    const compiled = compileVTimezone(
      observances.map((lines) => lines.map((line) => parseContentLine(line)!)),
    )
    if (!compiled) throw new Error('did not compile')
    return compiled
  }
  const at = (iso: string): number => Date.parse(iso)

  it('evaluates historical observances bounded by UNTIL', () => {
    const us = zone(
      [
        'DTSTART:19870405T020000',
        'TZOFFSETFROM:-0500',
        'TZOFFSETTO:-0400',
        'RRULE:FREQ=YEARLY;BYMONTH=4;BYDAY=1SU;UNTIL=20060402T070000Z',
      ],
      [
        'DTSTART:20070311T020000',
        'TZOFFSETFROM:-0500',
        'TZOFFSETTO:-0400',
        'RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=2SU',
      ],
      [
        'DTSTART:19671029T020000',
        'TZOFFSETFROM:-0400',
        'TZOFFSETTO:-0500',
        'RRULE:FREQ=YEARLY;BYMONTH=10;BYDAY=-1SU;UNTIL=20061029T060000Z',
      ],
      [
        'DTSTART:20071104T020000',
        'TZOFFSETFROM:-0400',
        'TZOFFSETTO:-0500',
        'RRULE:FREQ=YEARLY;BYMONTH=11;BYDAY=1SU',
      ],
    )
    expect(expectSameOffsets(us, 'America/New_York', 2004, 2009, 6 * HOUR_MS)).toBe(12)
  })

  it('stops a rule after COUNT onsets', () => {
    const counted = zone(
      [
        'DTSTART:20200308T020000',
        'TZOFFSETFROM:-0500',
        'TZOFFSETTO:-0400',
        'RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=2SU;COUNT=3',
      ],
      [
        'DTSTART:20201101T020000',
        'TZOFFSETFROM:-0400',
        'TZOFFSETTO:-0500',
        'RRULE:FREQ=YEARLY;BYMONTH=11;BYDAY=1SU',
      ],
    )
    expect(counted.offsetAt(at('2022-07-01T12:00:00Z'))).toBe(-4 * 3600)
    expect(counted.offsetAt(at('2023-07-01T12:00:00Z'))).toBe(-5 * 3600)
  })

  it('honours INTERVAL', () => {
    const everyOtherYear = zone(
      [
        'DTSTART:20200301T000000',
        'TZOFFSETFROM:+0000',
        'TZOFFSETTO:+0100',
        'RRULE:FREQ=YEARLY;INTERVAL=2;BYMONTH=3;BYMONTHDAY=1',
      ],
      [
        'DTSTART:20200901T000000',
        'TZOFFSETFROM:+0100',
        'TZOFFSETTO:+0000',
        'RRULE:FREQ=YEARLY;BYMONTH=9;BYMONTHDAY=1',
      ],
    )
    expect(everyOtherYear.offsetAt(at('2021-07-01T00:00:00Z'))).toBe(0)
    expect(everyOtherYear.offsetAt(at('2022-07-01T00:00:00Z'))).toBe(3600)
    expect(everyOtherYear.offsetAt(at('2023-07-01T00:00:00Z'))).toBe(0)
  })

  it('reads BYMONTHDAY counted from the end of the month', () => {
    const lastDay = zone(
      [
        'DTSTART:20200331T000000',
        'TZOFFSETFROM:+0000',
        'TZOFFSETTO:+0100',
        'RRULE:FREQ=YEARLY;BYMONTH=3;BYMONTHDAY=-1',
      ],
      [
        'DTSTART:20201001T000000',
        'TZOFFSETFROM:+0100',
        'TZOFFSETTO:+0000',
        'RRULE:FREQ=YEARLY;BYMONTH=10;BYMONTHDAY=1',
      ],
    )
    expect(lastDay.offsetAt(at('2026-03-30T23:59:59Z'))).toBe(0)
    expect(lastDay.offsetAt(at('2026-03-31T00:00:00Z'))).toBe(3600)
  })

  it('reads RDATE lists, including periods', () => {
    const listed = zone(
      [
        'DTSTART:20250301T020000',
        'TZOFFSETFROM:+0000',
        'TZOFFSETTO:+0100',
        'RDATE:20260301T020000,20270301T020000/PT1H',
      ],
      [
        'DTSTART:20250901T020000',
        'TZOFFSETFROM:+0100',
        'TZOFFSETTO:+0000',
        'RDATE:20260901T020000',
        'RDATE;VALUE=DATE:20270901',
      ],
    )
    expect(listed.offsetAt(at('2026-06-01T00:00:00Z'))).toBe(3600)
    expect(listed.offsetAt(at('2026-12-01T00:00:00Z'))).toBe(0)
    expect(listed.offsetAt(at('2027-06-01T00:00:00Z'))).toBe(3600)
    expect(listed.offsetAt(at('2027-12-01T00:00:00Z'))).toBe(0)
    expect(listed.offsetAt(at('2028-06-01T00:00:00Z'))).toBe(0)
  })

  it('uses the earliest observance offset before any onset', () => {
    const fixed = zone(['DTSTART:20200101T000000', 'TZOFFSETFROM:+0300', 'TZOFFSETTO:+0400'])
    expect(fixed.offsetAt(at('2019-06-01T00:00:00Z'))).toBe(3 * 3600)
    expect(fixed.offsetAt(at('2021-06-01T00:00:00Z'))).toBe(4 * 3600)
  })

  it('treats an unsupported RRULE as DTSTART only', () => {
    const monthly = zone([
      'DTSTART:20200101T000000',
      'TZOFFSETFROM:+0000',
      'TZOFFSETTO:+0200',
      'RRULE:FREQ=MONTHLY',
    ])
    expect(monthly.offsetAt(at('2026-06-01T00:00:00Z'))).toBe(7200)
  })

  it('skips observances without DTSTART or offsets, and compiles nothing without one', () => {
    expect(compileVTimezone([])).toBeUndefined()
    expect(
      compileVTimezone([
        [parseContentLine('TZOFFSETFROM:+0100')!, parseContentLine('TZOFFSETTO:+0200')!],
        [parseContentLine('DTSTART:20200101T000000')!, parseContentLine('TZOFFSETTO:+0200')!],
      ]),
    ).toBeUndefined()
  })
})

describe('Windows time-zone names', () => {
  const outlookInvite = loadFixture('outlook-invite.ics')

  it("evaluates Outlook's Pacific Standard Time definition like America/Los_Angeles", () => {
    const zone = compile(outlookInvite, 'Pacific Standard Time')
    expect(expectSameOffsets(zone, 'America/Los_Angeles', 2026, 2026)).toBe(2)
  })

  it("evaluates Outlook's Customized Time Zone (Central European rules) like Europe/Berlin", () => {
    const zone = compile(loadFixture('outlook-custom-tz.ics'), 'Customized Time Zone')
    expect(expectSameOffsets(zone, 'Europe/Berlin', 2025, 2027)).toBe(6)
  })

  it('reads a Windows TZID as its IANA zone, not as the file definition', () => {
    const [event] = fixedProvider.parse(outlookInvite).events
    expect(event).toMatchObject({ start: '2026-06-15T10:00:00', timezone: 'America/Los_Angeles' })
  })

  it.each(Object.entries(WINDOWS_ZONES))(
    'parses TZID=%j like its IANA zone %s',
    (windows, iana) => {
      const read = (tzid: string): unknown =>
        fixedProvider.parse(
          `BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:w@x\r\nDTSTART;TZID="${tzid}":20260715T120000\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n`,
        ).events[0]
      const expected = resolveZoneName(iana)
      expect(expected).toBeDefined()
      expect(read(windows)).toStrictEqual(read(iana))
      if (expected!.kind === 'iana') expect(read(windows)).toMatchObject({ timezone: expected!.tz })
    },
  )

  it.each([
    ['Pacific Standard Time', 'America/Los_Angeles', -7 * 3600],
    ['W. Europe Standard Time', 'Europe/Berlin', 2 * 3600],
    ['AUS Eastern Standard Time', 'Australia/Sydney', 10 * 3600],
    ['India Standard Time', null, 5.5 * 3600],
  ])('generates timezone %j as TZID %s with a matching VTIMEZONE', (windows, iana, julyOffset) => {
    const ics = fixedProvider.generate({
      events: [{ uid: 'w@x', summary: 'W', start: '2026-07-15T12:00:00', timezone: windows }],
    })
    const tz = (resolveZoneName(windows) as { kind: 'iana'; tz: string }).tz
    if (iana) expect(tz).toBe(iana)
    expect(componentLines(ics, 'VEVENT')).toContain(`DTSTART;TZID=${tz}:20260715T120000`)
    expect(componentLines(ics, 'VTIMEZONE')[1]).toBe(`TZID:${tz}`)
    expect(compile(ics).offsetAt(Date.UTC(2026, 6, 15, 12))).toBe(julyOffset)
  })
})
