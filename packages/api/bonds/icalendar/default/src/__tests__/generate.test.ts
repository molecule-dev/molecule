/**
 * Tests for `generate()` / `generateInvite()`: calendar framing, the four time
 * forms, all-day events, TZID + VTIMEZONE emission, reminders, organizer and
 * attendees, iTIP invitations, recurrence rules, TEXT escaping, refusal of
 * line-break injection, and 75-octet UTF-8 folding.
 *
 * @module
 */

import { describe, expect, it } from 'vitest'

import type { ICalCalendarOptions, ICalEvent } from '@molecule/api-icalendar'

import { ICalendarError } from '../errors.js'
import { createProvider } from '../provider.js'
import { DEFAULT_PROD_ID } from '../types.js'
import { componentLines, fixedProvider, logicalLines, physicalLines } from './helpers.js'

const base: ICalEvent = {
  uid: 'event-1@example.com',
  summary: 'Review',
  start: new Date('2026-05-01T14:00:00Z'),
}

const meeting: ICalEvent = {
  uid: 'booking-981@example.com',
  summary: 'Intro call',
  start: new Date('2026-05-04T15:00:00Z'),
  durationMinutes: 30,
  organizer: { email: 'host@example.com', name: 'Host' },
  attendees: [{ email: 'guest@example.org', name: 'Guest' }],
}

const gen = (events: ICalEvent[], options: Omit<ICalCalendarOptions, 'events'> = {}): string =>
  fixedProvider.generate({ ...options, events })

const eventLines = (
  event: Partial<ICalEvent>,
  options: Omit<ICalCalendarOptions, 'events'> = {},
): string[] => componentLines(gen([{ ...base, ...event }], options), 'VEVENT')

const lineOf = (lines: string[], name: string): string | undefined =>
  lines.find((line) => line.startsWith(`${name}:`) || line.startsWith(`${name};`))

/**
 * Runs a call that must throw an `ICalendarError` and returns that error.
 *
 * @param call - The call.
 * @returns The thrown error.
 */
function thrown(call: () => unknown): ICalendarError {
  try {
    call()
  } catch (error) {
    expect(error).toBeInstanceOf(ICalendarError)
    return error as ICalendarError
  }
  throw new Error('expected the call to throw an ICalendarError')
}

const eventError = (
  event: Partial<ICalEvent>,
  options: Omit<ICalCalendarOptions, 'events'> = {},
): ICalendarError => thrown(() => gen([{ ...base, ...event } as ICalEvent], options))

const octets = (line: string): number => Buffer.byteLength(line, 'utf8')

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/

describe('generate() calendar framing', () => {
  it('writes a minimal calendar exactly, with CRLF after every line', () => {
    const ics = gen([base])
    const expected = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      `PRODID:${DEFAULT_PROD_ID}`,
      'CALSCALE:GREGORIAN',
      'BEGIN:VEVENT',
      'UID:event-1@example.com',
      'DTSTAMP:20260401T000000Z',
      'DTSTART:20260501T140000Z',
      'SUMMARY:Review',
      'END:VEVENT',
      'END:VCALENDAR',
    ]
    expect(ics).toBe(`${expected.join('\r\n')}\r\n`)
  })

  it('writes an empty calendar when there are no events', () => {
    expect(logicalLines(gen([]))).toEqual([
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      `PRODID:${DEFAULT_PROD_ID}`,
      'CALSCALE:GREGORIAN',
      'END:VCALENDAR',
    ])
  })

  it('writes every calendar property in order', () => {
    const ics = gen([], {
      prodId: '-//Example Inc//Bookings//EN',
      method: 'PUBLISH',
      name: 'Team events, Q2',
      description: 'All team; events',
      timezone: 'America/New_York',
      refreshIntervalMinutes: 60,
    })
    expect(logicalLines(ics)).toEqual([
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//Example Inc//Bookings//EN',
      'CALSCALE:GREGORIAN',
      'METHOD:PUBLISH',
      'NAME:Team events\\, Q2',
      'X-WR-CALNAME:Team events\\, Q2',
      'DESCRIPTION:All team\\; events',
      'X-WR-CALDESC:All team\\; events',
      'X-WR-TIMEZONE:America/New_York',
      'REFRESH-INTERVAL;VALUE=DURATION:PT1H',
      'X-PUBLISHED-TTL:PT1H',
      'END:VCALENDAR',
    ])
  })

  it.each([
    [15, 'PT15M'],
    [90, 'PT1H30M'],
    [1.5, 'PT1M30S'],
    [1440, 'P1D'],
    [10080, 'P1W'],
  ])('writes a %j-minute refresh interval as %s', (minutes, duration) => {
    const lines = logicalLines(gen([], { refreshIntervalMinutes: minutes }))
    expect(lines).toContain(`REFRESH-INTERVAL;VALUE=DURATION:${duration}`)
    expect(lines).toContain(`X-PUBLISHED-TTL:${duration}`)
  })

  it.each([0, 0.5, -5, Number.NaN, Number.POSITIVE_INFINITY, '60'])(
    'rejects the refresh interval %j',
    (minutes) => {
      const error = thrown(() => gen([], { refreshIntervalMinutes: minutes as number }))
      expect(error.field).toBe('refreshIntervalMinutes')
      expect(error.code).toBe('invalid-input')
    },
  )

  it.each([
    ['america/new_york', 'America/New_York'],
    ['Eastern Standard Time', 'America/New_York'],
    ['/mozilla.org/20070129_1/Europe/Berlin', 'Europe/Berlin'],
    ['UTC', 'UTC'],
    ['Etc/UTC', 'UTC'],
  ])('writes the calendar time zone %j as X-WR-TIMEZONE:%s', (timezone, written) => {
    expect(logicalLines(gen([], { timezone }))).toContain(`X-WR-TIMEZONE:${written}`)
  })

  it('rejects an unknown calendar time zone, naming the field and the fix', () => {
    const error = thrown(() => gen([], { timezone: 'Mars/Olympus_Mons' }))
    expect(error.field).toBe('timezone')
    expect(error.message).toMatch(/not a time zone this runtime knows.*America\/New_York/)
  })

  it.each([
    [null, 'calendar'],
    ['ics', 'calendar'],
  ])('rejects the calendar %j', (calendar, field) => {
    expect(
      thrown(() => fixedProvider.generate(calendar as unknown as ICalCalendarOptions)).field,
    ).toBe(field)
  })

  it('rejects a calendar without an events array', () => {
    const error = thrown(() => fixedProvider.generate({} as ICalCalendarOptions))
    expect(error.message).toBe('events: must be an array of events.')
  })

  it.each(['FOO', 'request', 42])('rejects the method %j', (method) => {
    expect(thrown(() => gen([base], { method: method as 'PUBLISH' })).field).toBe('method')
  })

  it('rejects a non-string calendar name, description or prodId', () => {
    expect(thrown(() => gen([], { name: 5 as unknown as string })).field).toBe('name')
    expect(thrown(() => gen([], { description: {} as unknown as string })).field).toBe(
      'description',
    )
    expect(thrown(() => gen([], { prodId: null as unknown as string })).field).toBe('prodId')
  })

  it('writes the same bytes for the same input', () => {
    const calendar: ICalCalendarOptions = {
      name: 'Feed',
      events: [{ ...meeting, timezone: 'Europe/Berlin', alarms: [{ triggerMinutesBefore: 5 }] }],
    }
    expect(fixedProvider.generate(calendar)).toBe(fixedProvider.generate(calendar))
  })

  it('writes events in the order given', () => {
    const ics = gen([
      { ...base, uid: 'b@example.com' },
      { ...base, uid: 'a@example.com' },
      { ...base, uid: 'c@example.com' },
    ])
    expect(logicalLines(ics).filter((line) => line.startsWith('UID:'))).toEqual([
      'UID:b@example.com',
      'UID:a@example.com',
      'UID:c@example.com',
    ])
  })
})

describe('generate() event properties', () => {
  it('writes every event property in a fixed order', () => {
    const lines = eventLines({
      uid: 'full@example.com',
      summary: 'Planning',
      start: '2026-05-01T10:00:00',
      end: '2026-05-01T11:30:00',
      timezone: 'America/New_York',
      description: 'Agenda:\n1. Budget',
      location: 'Room 4, Building B',
      url: 'https://example.com/events/42',
      organizer: { email: 'host@example.com', name: 'Host' },
      attendees: [
        {
          email: 'guest@example.org',
          name: 'Guest',
          role: 'OPT-PARTICIPANT',
          partstat: 'ACCEPTED',
          rsvp: false,
        },
      ],
      status: 'CONFIRMED',
      sequence: 2,
      rrule: 'FREQ=WEEKLY;BYDAY=FR;COUNT=4',
      categories: ['Work', 'Planning'],
      created: new Date('2026-03-01T12:00:00Z'),
      lastModified: new Date('2026-03-02T12:00:00Z'),
      stamp: new Date('2026-03-03T12:00:00Z'),
      alarms: [{ triggerMinutesBefore: 10 }],
    })
    expect(lines).toEqual([
      'BEGIN:VEVENT',
      'UID:full@example.com',
      'DTSTAMP:20260303T120000Z',
      'DTSTART;TZID=America/New_York:20260501T100000',
      'DTEND;TZID=America/New_York:20260501T113000',
      'SUMMARY:Planning',
      'DESCRIPTION:Agenda:\\n1. Budget',
      'LOCATION:Room 4\\, Building B',
      'URL:https://example.com/events/42',
      'ORGANIZER;CN="Host":mailto:host@example.com',
      'ATTENDEE;CN="Guest";ROLE=OPT-PARTICIPANT;PARTSTAT=ACCEPTED;RSVP=FALSE:mailto:guest@example.org',
      'STATUS:CONFIRMED',
      'SEQUENCE:2',
      'RRULE:FREQ=WEEKLY;BYDAY=FR;COUNT=4',
      'CATEGORIES:Work,Planning',
      'CREATED:20260301T120000Z',
      'LAST-MODIFIED:20260302T120000Z',
      'BEGIN:VALARM',
      'ACTION:DISPLAY',
      'TRIGGER:-PT10M',
      'DESCRIPTION:Planning',
      'END:VALARM',
      'END:VEVENT',
    ])
  })

  it('uses the provider clock for DTSTAMP unless the event has a stamp', () => {
    expect(lineOf(eventLines({}), 'DTSTAMP')).toBe('DTSTAMP:20260401T000000Z')
    expect(lineOf(eventLines({ stamp: new Date('2025-12-31T23:59:59.999Z') }), 'DTSTAMP')).toBe(
      'DTSTAMP:20251231T235959Z',
    )
  })

  it('omits SUMMARY for an empty summary', () => {
    expect(lineOf(eventLines({ summary: '' }), 'SUMMARY')).toBeUndefined()
  })

  it('escapes a uid that holds TEXT separators', () => {
    expect(lineOf(eventLines({ uid: 'a,b;c\\d@example.com' }), 'UID')).toBe(
      'UID:a\\,b\\;c\\\\d@example.com',
    )
  })

  it.each(['TENTATIVE', 'CONFIRMED', 'CANCELLED'] as const)('writes STATUS:%s', (status) => {
    expect(lineOf(eventLines({ status }), 'STATUS')).toBe(`STATUS:${status}`)
  })

  it.each([0, 1, 2_147_483_647])('writes SEQUENCE:%j', (sequence) => {
    expect(lineOf(eventLines({ sequence }), 'SEQUENCE')).toBe(`SEQUENCE:${sequence}`)
  })

  it.each([-1, 1.5, 2_147_483_648, Number.NaN, '1'])('rejects the sequence %j', (sequence) => {
    expect(eventError({ sequence: sequence as number }).field).toBe('events[0].sequence')
  })

  it('rejects an unknown status', () => {
    expect(eventError({ status: 'DONE' as 'CONFIRMED' }).field).toBe('events[0].status')
  })

  it('writes categories as one escaped list and drops empty ones', () => {
    expect(lineOf(eventLines({ categories: ['Work', 'a,b', '', 'c;d'] }), 'CATEGORIES')).toBe(
      'CATEGORIES:Work,a\\,b,c\\;d',
    )
    expect(lineOf(eventLines({ categories: ['', ''] }), 'CATEGORIES')).toBeUndefined()
    expect(lineOf(eventLines({ categories: [] }), 'CATEGORIES')).toBeUndefined()
  })

  it('rejects categories that are not an array of strings', () => {
    expect(eventError({ categories: 'Work' as unknown as string[] }).field).toBe(
      'events[0].categories',
    )
    expect(eventError({ categories: ['ok', 5 as unknown as string] }).field).toBe(
      'events[0].categories[1]',
    )
  })

  it.each([
    ['created', 'events[0].created'],
    ['lastModified', 'events[0].lastModified'],
    ['stamp', 'events[0].stamp'],
  ] as const)('rejects an invalid %s Date', (key, field) => {
    expect(eventError({ [key]: new Date(Number.NaN) } as Partial<ICalEvent>).field).toBe(field)
    expect(eventError({ [key]: '2026-01-01' } as unknown as Partial<ICalEvent>).field).toBe(field)
  })

  it('rejects a clock that returns an invalid Date', () => {
    const broken = createProvider({ now: () => new Date(Number.NaN) })
    const error = thrown(() => broken.generate({ events: [base] }))
    expect(error.field).toBe('now()')
    expect(
      broken.generate({ events: [{ ...base, stamp: new Date('2026-01-01T00:00:00Z') }] }),
    ).toContain('DTSTAMP:20260101T000000Z')
  })

  it.each([
    [{ uid: '' }, 'events[0].uid', /is empty/],
    [{ uid: '   ' }, 'events[0].uid', /is empty/],
    [{ uid: 42 }, 'events[0].uid', /must be a string/],
    [{ uid: undefined }, 'events[0].uid', /must be a string/],
    [{ summary: undefined }, 'events[0].summary', /must be a string/],
    [{ summary: 7 }, 'events[0].summary', /must be a string/],
    [{ description: 7 }, 'events[0].description', /must be a string/],
    [{ location: null }, 'events[0].location', /must be a string/],
  ])('rejects %j', (patch, field, message) => {
    const error = eventError(patch as Partial<ICalEvent>)
    expect(error.field).toBe(field)
    expect(error.message).toMatch(message)
    expect(error.message.startsWith(`${field}: `)).toBe(true)
  })

  it.each([null, 'event', 5])('rejects the event %j', (event) => {
    const error = thrown(() => gen([event as unknown as ICalEvent]))
    expect(error.message).toBe('events[0]: must be an event object.')
  })

  it('rejects duplicate uids, naming both events', () => {
    const error = thrown(() =>
      gen([base, { ...base, uid: 'other@example.com' }, { ...base, summary: 'Again' }]),
    )
    expect(error.field).toBe('events[2].uid')
    expect(error.message).toMatch(/duplicates events\[0\]\.uid/)
  })

  it('reports the index of the offending event', () => {
    const error = thrown(() =>
      gen([base, { ...base, uid: 'second@example.com', summary: undefined as unknown as string }]),
    )
    expect(error.field).toBe('events[1].summary')
  })
})

describe('generate() times', () => {
  it.each([
    [new Date('2026-05-01T14:00:00Z'), 'DTSTART:20260501T140000Z'],
    ['2026-05-01T14:00:00Z', 'DTSTART:20260501T140000Z'],
    ['2026-05-01T14:00:00.987Z', 'DTSTART:20260501T140000Z'],
    ['2026-05-01T10:00:00-04:00', 'DTSTART:20260501T140000Z'],
    ['2026-05-01T16:00:00+0200', 'DTSTART:20260501T140000Z'],
    ['20260501T140000Z', 'DTSTART:20260501T140000Z'],
    ['2026-05-01T10:00:00', 'DTSTART:20260501T100000'],
    ['2026-05-01 10:00', 'DTSTART:20260501T100000'],
    ['20260501T100000', 'DTSTART:20260501T100000'],
  ])('writes the start %j without a zone as %s', (start, line) => {
    const ics = gen([{ ...base, start }])
    expect(lineOf(componentLines(ics, 'VEVENT'), 'DTSTART')).toBe(line)
    expect(ics).not.toContain('VTIMEZONE')
  })

  it.each([
    ['2026-05-01T10:00:00', 'DTSTART;TZID=America/New_York:20260501T100000'],
    [new Date('2026-05-01T14:00:00Z'), 'DTSTART;TZID=America/New_York:20260501T100000'],
    ['2026-05-01T14:00:00Z', 'DTSTART;TZID=America/New_York:20260501T100000'],
    [new Date('2026-01-15T14:00:00Z'), 'DTSTART;TZID=America/New_York:20260115T090000'],
  ])('writes the start %j in America/New_York as %s', (start, line) => {
    expect(lineOf(eventLines({ start, timezone: 'America/New_York' }), 'DTSTART')).toBe(line)
  })

  it('writes a wall-clock time in a UTC zone as a UTC instant', () => {
    const ics = gen([{ ...base, start: '2026-05-01T10:00:00', timezone: 'Etc/UTC' }])
    expect(lineOf(componentLines(ics, 'VEVENT'), 'DTSTART')).toBe('DTSTART:20260501T100000Z')
    expect(ics).not.toContain('VTIMEZONE')
  })

  it('applies the calendar time zone to events without their own, and lets an event override it', () => {
    const ics = gen(
      [
        { ...base, uid: 'a@example.com', start: '2026-05-01T10:00:00' },
        { ...base, uid: 'b@example.com', start: '2026-05-01T10:00:00', timezone: 'Asia/Tokyo' },
      ],
      { timezone: 'Europe/Berlin' },
    )
    expect(lineOf(componentLines(ics, 'VEVENT', 0), 'DTSTART')).toBe(
      'DTSTART;TZID=Europe/Berlin:20260501T100000',
    )
    expect(lineOf(componentLines(ics, 'VEVENT', 1), 'DTSTART')).toBe(
      'DTSTART;TZID=Asia/Tokyo:20260501T100000',
    )
  })

  it('writes the canonical zone name, never the caller text', () => {
    expect(
      lineOf(
        eventLines({ start: '2026-05-01T10:00:00', timezone: ' america/new_york\n' }),
        'DTSTART',
      ),
    ).toBe('DTSTART;TZID=America/New_York:20260501T100000')
    expect(
      lineOf(
        eventLines({ start: '2026-05-01T10:00:00', timezone: 'Pacific Standard Time' }),
        'DTSTART',
      ),
    ).toBe('DTSTART;TZID=America/Los_Angeles:20260501T100000')
  })

  it('writes DTEND in the start form', () => {
    expect(lineOf(eventLines({ end: new Date('2026-05-01T15:30:00Z') }), 'DTEND')).toBe(
      'DTEND:20260501T153000Z',
    )
    expect(
      lineOf(
        eventLines({
          start: '2026-05-01T10:00:00',
          end: '2026-05-01T11:00:00',
          timezone: 'Europe/Berlin',
        }),
        'DTEND',
      ),
    ).toBe('DTEND;TZID=Europe/Berlin:20260501T110000')
    expect(
      lineOf(eventLines({ start: '2026-05-01T10:00:00', end: '2026-05-01T12:00:00' }), 'DTEND'),
    ).toBe('DTEND:20260501T120000')
  })

  it.each([
    [30, 'PT30M'],
    [0, 'PT0S'],
    [0.5, 'PT30S'],
    [90, 'PT1H30M'],
    [1440, 'P1D'],
    [1500, 'P1DT1H'],
    [10080, 'P1W'],
  ])('writes durationMinutes %j as DURATION:%s', (durationMinutes, duration) => {
    const lines = eventLines({ durationMinutes })
    expect(lineOf(lines, 'DURATION')).toBe(`DURATION:${duration}`)
    expect(lineOf(lines, 'DTEND')).toBeUndefined()
  })

  it('writes neither DTEND nor DURATION for a point in time', () => {
    const lines = eventLines({})
    expect(lineOf(lines, 'DTEND')).toBeUndefined()
    expect(lineOf(lines, 'DURATION')).toBeUndefined()
  })

  it('rejects both end and durationMinutes', () => {
    const error = eventError({ end: new Date('2026-05-01T15:00:00Z'), durationMinutes: 60 })
    expect(error.message).toBe('events[0]: has both end and durationMinutes. Give one of them.')
  })

  it.each([new Date('2026-05-01T14:00:00Z'), new Date('2026-05-01T13:00:00Z')])(
    'rejects the end %j, which is not after the start',
    (end) => {
      expect(eventError({ end }).message).toBe('events[0].end: must be after start.')
    },
  )

  it('rejects an end in another form than the start', () => {
    const error = eventError({ end: '2026-05-01T16:00:00' })
    expect(error.field).toBe('events[0].end')
    expect(error.message).toMatch(/same form as start/)
  })

  it.each([-1, Number.NaN, '30'])('rejects the duration %j', (durationMinutes) => {
    expect(eventError({ durationMinutes: durationMinutes as number }).field).toBe(
      'events[0].durationMinutes',
    )
  })

  it.each([
    ['2026-13-01', /is not a date or date-time/],
    ['tomorrow', /is not a date or date-time/],
    ['2026-02-30T10:00:00', /is not a date or date-time/],
    [new Date(Number.NaN), /must be a valid Date/],
    [12345, /must be a Date or a string/],
    [undefined, /must be a Date or a string/],
    [new Date(Date.UTC(10000, 0, 1)), /must fall in the years 0000/],
  ])('rejects the start %j', (start, message) => {
    const error = eventError({ start: start as Date })
    expect(error.field).toBe('events[0].start')
    expect(error.message).toMatch(message)
  })

  it('rejects an unknown event time zone', () => {
    const error = eventError({ timezone: 'Not/AZone' })
    expect(error.field).toBe('events[0].timezone')
    expect(error.message).toMatch(/"Not\/AZone" is not a time zone this runtime knows/)
  })
})

describe('generate() all-day events', () => {
  it.each([
    [{ start: '2026-05-01' }],
    [{ start: '2026-05-01', allDay: true }],
    [{ start: '20260501', allDay: true }],
  ])('writes %j as a DATE with no end', (patch) => {
    const lines = eventLines(patch)
    expect(lineOf(lines, 'DTSTART')).toBe('DTSTART;VALUE=DATE:20260501')
    expect(lineOf(lines, 'DTEND')).toBeUndefined()
    expect(lineOf(lines, 'DURATION')).toBeUndefined()
  })

  it('writes an exclusive DATE end', () => {
    expect(lineOf(eventLines({ start: '2026-05-01', end: '2026-05-03' }), 'DTEND')).toBe(
      'DTEND;VALUE=DATE:20260503',
    )
  })

  it('ignores the time zone for all-day dates and emits no VTIMEZONE', () => {
    const ics = gen([{ ...base, start: '2026-05-01', timezone: 'America/New_York' }], {
      timezone: 'Europe/Berlin',
    })
    expect(lineOf(componentLines(ics, 'VEVENT'), 'DTSTART')).toBe('DTSTART;VALUE=DATE:20260501')
    expect(ics).not.toContain('BEGIN:VTIMEZONE')
  })

  it.each(['2026-05-01', '2026-04-30'])(
    'rejects the end %j as not after the start, explaining exclusive ends',
    (end) => {
      expect(eventError({ start: '2026-05-01', end }).message).toBe(
        'events[0].end: must be after start. All-day ends are EXCLUSIVE: a one-day event on 2026-05-01 has end "2026-05-02" (or no end).',
      )
    },
  )

  it.each([
    [
      { start: new Date('2026-05-01T00:00:00Z'), allDay: true },
      'events[0].start',
      /is a Date, but the event is all-day/,
    ],
    [
      { start: '2026-05-01T10:00:00', allDay: true },
      'events[0].start',
      /has a time, but the event is all-day/,
    ],
    [{ start: '2026-05-01', allDay: false }, 'events[0].start', /allDay is false/],
    [{ start: '2026-05-01', end: new Date('2026-05-02T00:00:00Z') }, 'events[0].end', /is a Date/],
    [{ start: '2026-05-01', end: '2026-05-02T10:00:00' }, 'events[0].end', /has a time/],
    [{ start: '2026-05-01T10:00:00', end: '2026-05-02' }, 'events[0].end', /date without a time/],
    [{ start: '2026-05-01', allDay: 'yes' }, 'events[0].allDay', /must be a boolean/],
  ])('rejects %j', (patch, field, message) => {
    const error = eventError(patch as Partial<ICalEvent>)
    expect(error.field).toBe(field)
    expect(error.message).toMatch(message)
  })

  it.each([
    [1440, 'P1D'],
    [4320, 'P3D'],
    [10080, 'P1W'],
  ])('writes durationMinutes %j as DURATION:%s', (durationMinutes, duration) => {
    expect(lineOf(eventLines({ start: '2026-05-01', durationMinutes }), 'DURATION')).toBe(
      `DURATION:${duration}`,
    )
  })

  it.each([0, 60, 1500])(
    'rejects durationMinutes %j, which is not whole days',
    (durationMinutes) => {
      const error = eventError({ start: '2026-05-01', durationMinutes })
      expect(error.field).toBe('events[0].durationMinutes')
      expect(error.message).toMatch(/whole days/)
    },
  )
})

describe('generate() TZID and VTIMEZONE', () => {
  const NEW_YORK = [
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
  ]

  const vtimezoneIds = (ics: string): string[] => {
    const lines = logicalLines(ics)
    return lines
      .filter((line, i) => line.startsWith('TZID:') && lines.lastIndexOf('BEGIN:VTIMEZONE', i) >= 0)
      .map((line) => line.slice(5))
  }

  const referencedIds = (ics: string): string[] => [
    ...new Set(
      logicalLines(ics)
        .map((line) => /^[A-Z-]+;(?:[^:]*;)?TZID=([^;:]+)[;:]/.exec(line)?.[1])
        .filter((tz): tz is string => tz !== undefined),
    ),
  ]

  it('writes the VTIMEZONE for a zoned event between the calendar properties and the events', () => {
    const ics = gen([{ ...base, start: '2026-05-01T10:00:00', timezone: 'America/New_York' }], {
      name: 'Feed',
    })
    const lines = logicalLines(ics)
    expect(componentLines(ics, 'VTIMEZONE')).toEqual(NEW_YORK)
    expect(lines.indexOf('BEGIN:VTIMEZONE')).toBe(lines.indexOf('X-WR-CALNAME:Feed') + 1)
    expect(lines.indexOf('END:VTIMEZONE')).toBe(lines.indexOf('BEGIN:VEVENT') - 1)
  })

  it('writes one VTIMEZONE per zone, in first-use order, for every TZID used', () => {
    const ics = gen(
      [
        { ...base, uid: '1@x', start: '2026-05-01T10:00:00', timezone: 'America/New_York' },
        {
          ...base,
          uid: '2@x',
          start: '2030-07-01T10:00:00',
          end: '2030-07-01T11:00:00',
          timezone: 'America/New_York',
        },
        { ...base, uid: '3@x', start: new Date('2026-06-01T08:00:00Z') },
        { ...base, uid: '4@x', start: '2026-06-01T09:00:00' },
        { ...base, uid: '5@x', start: '2026-06-02' },
      ],
      { timezone: 'Europe/Berlin' },
    )
    expect(vtimezoneIds(ics)).toEqual(['America/New_York', 'Europe/Berlin'])
    expect(referencedIds(ics).sort()).toEqual(['America/New_York', 'Europe/Berlin'])
    expect(logicalLines(ics).filter((line) => line === 'BEGIN:VTIMEZONE')).toHaveLength(2)
  })

  it('writes no VTIMEZONE when no time carries a TZID', () => {
    const ics = gen([
      { ...base, uid: '1@x' },
      { ...base, uid: '2@x', start: '2026-05-01T10:00:00' },
      { ...base, uid: '3@x', start: '2026-05-01' },
      { ...base, uid: '4@x', start: '2026-05-01T10:00:00', timezone: 'UTC' },
    ])
    expect(ics).not.toContain('VTIMEZONE')
    expect(referencedIds(ics)).toEqual([])
  })

  it('writes a VTIMEZONE when a Date is placed in the calendar zone', () => {
    const ics = gen([base], { timezone: 'America/New_York' })
    expect(lineOf(componentLines(ics, 'VEVENT'), 'DTSTART')).toBe(
      'DTSTART;TZID=America/New_York:20260501T100000',
    )
    expect(componentLines(ics, 'VTIMEZONE')).toEqual(NEW_YORK)
  })

  it('maps a Windows zone name to its IANA zone for both TZID and VTIMEZONE', () => {
    const ics = gen([
      { ...base, start: '2026-05-01T10:00:00', timezone: 'W. Europe Standard Time' },
    ])
    expect(referencedIds(ics)).toEqual(['Europe/Berlin'])
    expect(vtimezoneIds(ics)).toEqual(['Europe/Berlin'])
  })

  it('covers ten years of an open-ended recurrence in a zone without a yearly rule', () => {
    const transitionYears = (ics: string): number[] =>
      componentLines(ics, 'VTIMEZONE')
        .filter((line) => /^(?:DTSTART|RDATE):/.test(line))
        .flatMap((line) => line.slice(line.indexOf(':') + 1).split(','))
        .map((value) => Number(value.slice(0, 4)))
    // Palestine's daylight-time dates follow Ramadan, so no single yearly rule fits: the
    // component lists every transition, and its last year shows how far it covers.
    const event: ICalEvent = { ...base, start: '2026-06-01T10:00:00', timezone: 'Asia/Gaza' }

    const single = gen([event])
    expect(componentLines(single, 'VTIMEZONE').some((line) => line.startsWith('RRULE:'))).toBe(
      false,
    )
    expect(Math.max(...transitionYears(single))).toBe(2026)

    expect(Math.max(...transitionYears(gen([{ ...event, rrule: 'FREQ=WEEKLY' }])))).toBe(2036)
    expect(
      Math.max(
        ...transitionYears(gen([{ ...event, rrule: 'FREQ=WEEKLY;UNTIL=20280101T000000Z' }])),
      ),
    ).toBe(2028)
  })

  it('refuses times in one zone that span more than 500 years', () => {
    const error = eventError({
      start: '1500-01-01T10:00:00',
      end: '2026-01-01T10:00:00',
      timezone: 'America/New_York',
    })
    expect(error.message).toBe(
      'events: times in America/New_York span more than 500 different years.',
    )
  })
})

describe('generate() reminders (VALARM)', () => {
  const alarmLines = (event: Partial<ICalEvent>, index = 0): string[] =>
    componentLines(gen([{ ...base, ...event }]), 'VALARM', index)

  it('writes a DISPLAY reminder that shows the summary', () => {
    expect(alarmLines({ alarms: [{ triggerMinutesBefore: 15 }] })).toEqual([
      'BEGIN:VALARM',
      'ACTION:DISPLAY',
      'TRIGGER:-PT15M',
      'DESCRIPTION:Review',
      'END:VALARM',
    ])
  })

  it('writes an EMAIL reminder addressed to the organizer', () => {
    expect(
      alarmLines({
        organizer: { email: 'host@example.com' },
        alarms: [{ triggerMinutesBefore: 60, action: 'EMAIL', description: 'Prep, then join' }],
      }),
    ).toEqual([
      'BEGIN:VALARM',
      'ACTION:EMAIL',
      'TRIGGER:-PT1H',
      'DESCRIPTION:Prep\\, then join',
      'SUMMARY:Review',
      'ATTENDEE:mailto:host@example.com',
      'END:VALARM',
    ])
  })

  it.each([
    [0, 'PT0S'],
    [-10, 'PT10M'],
    [0.5, '-PT30S'],
    [90, '-PT1H30M'],
    [1440, '-P1D'],
    [10080, '-P1W'],
  ])('writes triggerMinutesBefore %j as TRIGGER:%s', (triggerMinutesBefore, trigger) => {
    expect(alarmLines({ alarms: [{ triggerMinutesBefore }] })).toContain(`TRIGGER:${trigger}`)
  })

  it('writes several reminders in order', () => {
    const event = {
      alarms: [{ triggerMinutesBefore: 60, description: 'One hour' }, { triggerMinutesBefore: 5 }],
    }
    expect(alarmLines(event, 0)).toContain('DESCRIPTION:One hour')
    expect(alarmLines(event, 1)).toContain('TRIGGER:-PT5M')
  })

  it('falls back to the summary, then to "Reminder", for the text', () => {
    expect(alarmLines({ alarms: [{ triggerMinutesBefore: 5, description: '' }] })).toContain(
      'DESCRIPTION:Review',
    )
    expect(alarmLines({ summary: '', alarms: [{ triggerMinutesBefore: 5 }] })).toContain(
      'DESCRIPTION:Reminder',
    )
    expect(
      alarmLines({
        summary: '',
        organizer: { email: 'host@example.com' },
        alarms: [{ triggerMinutesBefore: 5, action: 'EMAIL' }],
      }),
    ).toContain('SUMMARY:Reminder')
  })

  it('refuses an EMAIL reminder without an organizer', () => {
    const error = eventError({ alarms: [{ triggerMinutesBefore: 5, action: 'EMAIL' }] })
    expect(error.field).toBe('events[0].alarms[0]')
    expect(error.message).toMatch(/set event\.organizer or use action "DISPLAY"/)
  })

  it.each([
    [{ alarms: 'soon' }, 'events[0].alarms'],
    [{ alarms: [null] }, 'events[0].alarms[0]'],
    [{ alarms: [{}] }, 'events[0].alarms[0].triggerMinutesBefore'],
    [{ alarms: [{ triggerMinutesBefore: '15' }] }, 'events[0].alarms[0].triggerMinutesBefore'],
    [
      { alarms: [{ triggerMinutesBefore: Number.NaN }] },
      'events[0].alarms[0].triggerMinutesBefore',
    ],
    [{ alarms: [{ triggerMinutesBefore: 5, action: 'AUDIO' }] }, 'events[0].alarms[0].action'],
    [{ alarms: [{ triggerMinutesBefore: 5, description: 5 }] }, 'events[0].alarms[0].description'],
  ])('rejects %j', (patch, field) => {
    expect(eventError(patch as unknown as Partial<ICalEvent>).field).toBe(field)
  })
})

describe('generate() organizer and attendees', () => {
  it('writes the organizer with and without a display name', () => {
    expect(
      lineOf(
        eventLines({ organizer: { email: 'host@example.com', name: 'Host Name' } }),
        'ORGANIZER',
      ),
    ).toBe('ORGANIZER;CN="Host Name":mailto:host@example.com')
    expect(lineOf(eventLines({ organizer: { email: 'host@example.com' } }), 'ORGANIZER')).toBe(
      'ORGANIZER:mailto:host@example.com',
    )
    expect(
      lineOf(eventLines({ organizer: { email: 'host@example.com', name: '' } }), 'ORGANIZER'),
    ).toBe('ORGANIZER:mailto:host@example.com')
  })

  it.each(['mailto:host@example.com', 'MAILTO:host@example.com', '  host@example.com  '])(
    'normalizes the address %j',
    (email) => {
      expect(lineOf(eventLines({ organizer: { email } }), 'ORGANIZER')).toBe(
        'ORGANIZER:mailto:host@example.com',
      )
    },
  )

  it('writes attendee parameters in a fixed order', () => {
    const lines = eventLines({
      attendees: [
        { email: 'a@example.com' },
        { email: 'b@example.com', name: 'B', role: 'CHAIR', partstat: 'TENTATIVE', rsvp: true },
        { email: 'c@example.com', role: 'NON-PARTICIPANT' },
      ],
    })
    expect(lines.filter((line) => line.startsWith('ATTENDEE'))).toEqual([
      'ATTENDEE:mailto:a@example.com',
      'ATTENDEE;CN="B";ROLE=CHAIR;PARTSTAT=TENTATIVE;RSVP=TRUE:mailto:b@example.com',
      'ATTENDEE;ROLE=NON-PARTICIPANT:mailto:c@example.com',
    ])
  })

  it('quotes display names and caret-encodes quotes and carets (RFC 6868)', () => {
    expect(
      lineOf(
        eventLines({ organizer: { email: 'h@example.com', name: 'Smith, "Al" ^ Jr.; Esq: CEO' } }),
        'ORGANIZER',
      ),
    ).toBe('ORGANIZER;CN="Smith, ^\'Al^\' ^^ Jr.; Esq: CEO":mailto:h@example.com')
  })

  it.each([
    'not-an-email',
    'a@b c',
    '<a@example.com>',
    'a@',
    '@example.com',
    '"a"@example.com',
    '',
    'a@b@c d',
  ])('rejects the email %j', (email) => {
    expect(eventError({ attendees: [{ email: 'ok@example.com' }, { email }] }).field).toBe(
      'events[0].attendees[1].email',
    )
    expect(eventError({ organizer: { email } }).field).toBe('events[0].organizer.email')
  })

  it.each([
    [{ organizer: null }, 'events[0].organizer'],
    [{ organizer: 'host@example.com' }, 'events[0].organizer'],
    [{ organizer: { email: 'h@example.com', name: 5 } }, 'events[0].organizer.name'],
    [{ attendees: 'guest@example.org' }, 'events[0].attendees'],
    [{ attendees: [null] }, 'events[0].attendees[0]'],
    [{ attendees: [{ email: 'g@example.org', role: 'BOSS' }] }, 'events[0].attendees[0].role'],
    [
      { attendees: [{ email: 'g@example.org', partstat: 'MAYBE' }] },
      'events[0].attendees[0].partstat',
    ],
    [{ attendees: [{ email: 'g@example.org', rsvp: 'yes' }] }, 'events[0].attendees[0].rsvp'],
    [{ attendees: [{ email: 'g@example.org', name: ['G'] }] }, 'events[0].attendees[0].name'],
  ])('rejects %j', (patch, field) => {
    expect(eventError(patch as unknown as Partial<ICalEvent>).field).toBe(field)
  })
})

describe('generateInvite()', () => {
  it('writes a complete REQUEST with iTIP attendee defaults and sequence 0', () => {
    expect(logicalLines(fixedProvider.generateInvite(meeting))).toEqual([
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      `PRODID:${DEFAULT_PROD_ID}`,
      'CALSCALE:GREGORIAN',
      'METHOD:REQUEST',
      'BEGIN:VEVENT',
      'UID:booking-981@example.com',
      'DTSTAMP:20260401T000000Z',
      'DTSTART:20260504T150000Z',
      'DURATION:PT30M',
      'SUMMARY:Intro call',
      'ORGANIZER;CN="Host":mailto:host@example.com',
      'ATTENDEE;CN="Guest";ROLE=REQ-PARTICIPANT;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:guest@example.org',
      'SEQUENCE:0',
      'END:VEVENT',
      'END:VCALENDAR',
    ])
  })

  it('treats an explicit REQUEST like the default', () => {
    expect(fixedProvider.generateInvite(meeting, 'REQUEST')).toBe(
      fixedProvider.generateInvite(meeting),
    )
  })

  it('keeps attendee settings and the sequence the caller gave', () => {
    const lines = componentLines(
      fixedProvider.generateInvite({
        ...meeting,
        sequence: 3,
        attendees: [
          { email: 'chair@example.org', role: 'CHAIR', partstat: 'ACCEPTED', rsvp: false },
        ],
      }),
      'VEVENT',
    )
    expect(lineOf(lines, 'ATTENDEE')).toBe(
      'ATTENDEE;ROLE=CHAIR;PARTSTAT=ACCEPTED;RSVP=FALSE:mailto:chair@example.org',
    )
    expect(lineOf(lines, 'SEQUENCE')).toBe('SEQUENCE:3')
  })

  it('writes a CANCEL with STATUS:CANCELLED and the attendees as given', () => {
    const ics = fixedProvider.generateInvite(
      { ...meeting, sequence: 1, status: 'CONFIRMED' },
      'CANCEL',
    )
    const lines = componentLines(ics, 'VEVENT')
    expect(logicalLines(ics)).toContain('METHOD:CANCEL')
    expect(lines.filter((line) => line.startsWith('STATUS'))).toEqual(['STATUS:CANCELLED'])
    expect(lineOf(lines, 'ATTENDEE')).toBe('ATTENDEE;CN="Guest":mailto:guest@example.org')
    expect(lineOf(lines, 'SEQUENCE')).toBe('SEQUENCE:1')
    expect(lineOf(lines, 'UID')).toBe('UID:booking-981@example.com')
  })

  it('does not modify the caller event', () => {
    const event: ICalEvent = structuredClone(meeting)
    fixedProvider.generateInvite(event)
    fixedProvider.generateInvite(event, 'CANCEL')
    expect(event).toStrictEqual(meeting)
  })

  it('writes the event time zone in an invite', () => {
    const ics = fixedProvider.generateInvite({
      ...meeting,
      start: '2026-05-04T11:00:00',
      timezone: 'America/New_York',
    })
    expect(lineOf(componentLines(ics, 'VEVENT'), 'DTSTART')).toBe(
      'DTSTART;TZID=America/New_York:20260504T110000',
    )
    expect(componentLines(ics, 'VTIMEZONE')[1]).toBe('TZID:America/New_York')
  })

  it.each([
    [{ organizer: undefined }, 'event.organizer', /is required for METHOD:REQUEST/],
    [{ attendees: undefined }, 'event.attendees', /a REQUEST needs at least one attendee/],
    [{ attendees: [] }, 'event.attendees', /a REQUEST needs at least one attendee/],
    [{ uid: 'a@x\r\nX:1' }, 'event.uid', /line break/],
    [
      { end: new Date('2026-05-04T14:00:00Z'), durationMinutes: undefined },
      'event.end',
      /must be after start/,
    ],
  ])('rejects the invite %j', (patch, field, message) => {
    const error = thrown(() => fixedProvider.generateInvite({ ...meeting, ...patch } as ICalEvent))
    expect(error.field).toBe(field)
    expect(error.message).toMatch(message)
  })

  it('rejects a CANCEL without attendees', () => {
    const error = thrown(() =>
      fixedProvider.generateInvite({ ...meeting, attendees: [] }, 'CANCEL'),
    )
    expect(error.message).toBe('event.attendees: a CANCEL needs at least one attendee.')
  })

  it.each(['PUBLISH', 'REPLY', 'request', 1])('rejects the method %j', (method) => {
    const error = thrown(() => fixedProvider.generateInvite(meeting, method as 'REQUEST'))
    expect(error.message).toBe('method: must be one of "REQUEST", "CANCEL".')
  })

  it.each([null, 'event'])('rejects the event %j', (event) => {
    expect(thrown(() => fixedProvider.generateInvite(event as unknown as ICalEvent)).message).toBe(
      'event: must be an event object.',
    )
  })
})

describe('generate() with an iTIP method', () => {
  it('does not fill attendee defaults (only generateInvite does)', () => {
    const ics = gen([meeting], { method: 'REQUEST' })
    expect(lineOf(componentLines(ics, 'VEVENT'), 'ATTENDEE')).toBe(
      'ATTENDEE;CN="Guest":mailto:guest@example.org',
    )
  })

  it.each([0, 2])('refuses a REQUEST with %j events', (count) => {
    const events = Array.from({ length: count }, (_, i) => ({
      ...meeting,
      uid: `${i}@example.com`,
    }))
    expect(thrown(() => gen(events, { method: 'REQUEST' })).message).toBe(
      `events: a REQUEST carries exactly one event (got ${count}). Send one message per meeting.`,
    )
  })

  it('writes a REPLY with one attendee and its partstat', () => {
    const ics = gen(
      [{ ...meeting, attendees: [{ email: 'guest@example.org', partstat: 'ACCEPTED' }] }],
      {
        method: 'REPLY',
      },
    )
    expect(logicalLines(ics)).toContain('METHOD:REPLY')
    expect(lineOf(componentLines(ics, 'VEVENT'), 'ATTENDEE')).toBe(
      'ATTENDEE;PARTSTAT=ACCEPTED:mailto:guest@example.org',
    )
  })

  it.each([
    [[{ email: 'guest@example.org' }]],
    [
      [
        { email: 'a@example.org', partstat: 'ACCEPTED' },
        { email: 'b@example.org', partstat: 'DECLINED' },
      ],
    ],
  ])('refuses a REPLY with attendees %j', (attendees) => {
    const error = thrown(() => gen([{ ...meeting, attendees } as ICalEvent], { method: 'REPLY' }))
    expect(error.field).toBe('events[0].attendees')
  })

  it('allows PUBLISH with any number of events and no organizer', () => {
    const ics = gen([base, { ...base, uid: 'second@example.com' }], { method: 'PUBLISH' })
    expect(logicalLines(ics).filter((line) => line === 'BEGIN:VEVENT')).toHaveLength(2)
  })
})

describe('generate() recurrence rules', () => {
  it.each([
    ['FREQ=WEEKLY;BYDAY=MO,WE;COUNT=10', 'RRULE:FREQ=WEEKLY;BYDAY=MO,WE;COUNT=10'],
    ['RRULE:FREQ=DAILY', 'RRULE:FREQ=DAILY'],
    ['freq=daily;interval=2', 'RRULE:FREQ=DAILY;INTERVAL=2'],
    [' FREQ=MONTHLY;BYMONTHDAY=-1 ', 'RRULE:FREQ=MONTHLY;BYMONTHDAY=-1'],
    ['FREQ=YEARLY;BYMONTH=5;BYDAY=2SU', 'RRULE:FREQ=YEARLY;BYMONTH=5;BYDAY=2SU'],
  ])('writes %j as %s', (rrule, line) => {
    expect(lineOf(eventLines({ rrule }), 'RRULE')).toBe(line)
  })

  it.each([
    ['', /is empty/],
    ['FREQ=SOMETIMES', /invalid FREQ/],
    ['COUNT=5', /needs FREQ/],
    ['FREQ=DAILY;COUNT=5;UNTIL=20260601T000000Z', /both UNTIL and COUNT/],
    ['FREQ=DAILY;FREQ=WEEKLY', /repeats FREQ/],
    ['FREQ=DAILY;X-NAME=1', /unknown or malformed rule part/],
    ['FREQ=WEEKLY;BYDAY=XX', /invalid BYDAY/],
  ])('rejects %j', (rrule, message) => {
    const error = eventError({ rrule })
    expect(error.field).toBe('events[0].rrule')
    expect(error.message).toMatch(message)
  })

  it.each([
    [{ start: '2026-05-01' }, 'FREQ=DAILY;UNTIL=20260510'],
    [{ start: new Date('2026-05-01T14:00:00Z') }, 'FREQ=DAILY;UNTIL=20260510T140000Z'],
    [
      { start: '2026-05-01T10:00:00', timezone: 'Europe/Berlin' },
      'FREQ=DAILY;UNTIL=20260510T080000Z',
    ],
    [{ start: '2026-05-01T10:00:00' }, 'FREQ=DAILY;UNTIL=20260510T100000'],
  ])('accepts an UNTIL in the form %j needs', (patch, rrule) => {
    expect(lineOf(eventLines({ ...patch, rrule }), 'RRULE')).toBe(`RRULE:${rrule}`)
  })

  it.each([
    [{ start: '2026-05-01' }, 'FREQ=DAILY;UNTIL=20260510T000000Z', /a date \(YYYYMMDD\)/],
    [{ start: new Date('2026-05-01T14:00:00Z') }, 'FREQ=DAILY;UNTIL=20260510', /a UTC date-time/],
    [
      { start: '2026-05-01T10:00:00', timezone: 'Europe/Berlin' },
      'FREQ=DAILY;UNTIL=20260510T100000',
      /a UTC date-time/,
    ],
    [{ start: '2026-05-01T10:00:00' }, 'FREQ=DAILY;UNTIL=20260510T100000Z', /without Z/],
  ])('rejects an UNTIL in the wrong form for %j', (patch, rrule, message) => {
    const error = eventError({ ...patch, rrule })
    expect(error.field).toBe('events[0].rrule')
    expect(error.message).toMatch(message)
  })
})

describe('generate() TEXT escaping', () => {
  it('escapes backslash, semicolon and comma', () => {
    expect(lineOf(eventLines({ summary: 'Lunch, drinks; snacks \\ more' }), 'SUMMARY')).toBe(
      'SUMMARY:Lunch\\, drinks\\; snacks \\\\ more',
    )
  })

  it('writes every kind of line break as \\n', () => {
    expect(
      lineOf(eventLines({ description: 'a\nb\r\nc\rd\u2028e\u2029f\u0085g' }), 'DESCRIPTION'),
    ).toBe('DESCRIPTION:a\\nb\\nc\\nd\\ne\\nf\\ng')
  })

  it('keeps tabs, colons, quotes and non-ASCII text and drops other control characters', () => {
    expect(
      lineOf(
        eventLines({ location: 'Note:\t"quoted"\u0000\u0007\u001b Café 🚀 会議室' }),
        'LOCATION',
      ),
    ).toBe('LOCATION:Note:\t"quoted" Café 🚀 会議室')
  })

  it('escapes the calendar name, description and prodId', () => {
    const lines = logicalLines(
      gen([], { name: 'A, B', description: 'C; D\nE', prodId: '-//X, Inc//Y//EN' }),
    )
    expect(lines).toContain('NAME:A\\, B')
    expect(lines).toContain('X-WR-CALDESC:C\\; D\\nE')
    expect(lines).toContain('PRODID:-//X\\, Inc//Y//EN')
  })
})

describe('generate() refuses CRLF injection', () => {
  const forged =
    'x\r\nATTENDEE:mailto:evil@attacker.example\r\nEND:VEVENT\r\nBEGIN:VEVENT\r\nUID:forged'

  it('keeps hostile free text inside its own property, and parse() reads it back intact', () => {
    const ics = fixedProvider.generate({
      name: forged,
      description: forged,
      events: [
        {
          ...base,
          summary: forged,
          description: forged,
          location: forged,
          organizer: { email: 'host@example.com', name: forged },
          attendees: [{ email: 'guest@example.org', name: forged }],
          categories: [forged],
          alarms: [{ triggerMinutesBefore: 5, description: forged }],
        },
      ],
    })
    const lines = logicalLines(ics)
    expect(lines.filter((line) => line === 'BEGIN:VEVENT')).toHaveLength(1)
    expect(lines.filter((line) => line === 'END:VEVENT')).toHaveLength(1)
    expect(lines.filter((line) => line.startsWith('ATTENDEE'))).toHaveLength(1)
    expect(lines.some((line) => line.startsWith('UID:forged'))).toBe(false)

    const unescaped = forged.replace(/\r\n/g, '\n')
    const collapsed = 'x ATTENDEE:mailto:evil@attacker.example END:VEVENT BEGIN:VEVENT UID:forged'
    const parsed = fixedProvider.parse(ics)
    expect(parsed.name).toBe(unescaped)
    expect(parsed.events).toHaveLength(1)
    const [event] = parsed.events
    expect(event).toMatchObject({
      uid: base.uid,
      summary: unescaped,
      description: unescaped,
      location: unescaped,
      categories: [unescaped],
      organizer: { email: 'host@example.com', name: collapsed },
      attendees: [{ email: 'guest@example.org', name: collapsed }],
      alarms: [{ triggerMinutesBefore: 5, action: 'DISPLAY', description: unescaped }],
    })
  })

  it.each([
    ['uid CRLF', { uid: 'a@x\r\nATTENDEE:mailto:evil@x' }, 'events[0].uid'],
    ['uid LF', { uid: 'a@x\nX-INJECTED:1' }, 'events[0].uid'],
    ['uid CR', { uid: 'a@x\rX-INJECTED:1' }, 'events[0].uid'],
    ['uid LINE SEPARATOR', { uid: 'a@x\u2028X-INJECTED:1' }, 'events[0].uid'],
    ['uid NEL', { uid: 'a@x\u0085X-INJECTED:1' }, 'events[0].uid'],
    ['uid NUL', { uid: 'a@x\u0000' }, 'events[0].uid'],
    ['uid tab', { uid: 'a@x\t' }, 'events[0].uid'],
    [
      'organizer email',
      { organizer: { email: 'host@example.com\r\nATTENDEE:mailto:evil@x' } },
      'events[0].organizer.email',
    ],
    [
      'attendee email',
      { attendees: [{ email: 'guest@example.org\nX-INJECTED:1' }] },
      'events[0].attendees[0].email',
    ],
    ['url', { url: 'https://example.com/\r\nX-INJECTED:1' }, 'events[0].url'],
    ['rrule', { rrule: 'FREQ=DAILY\r\nATTENDEE:mailto:evil@x' }, 'events[0].rrule'],
  ])('refuses a line break in the %s', (_label, patch, field) => {
    const error = eventError(patch as Partial<ICalEvent>)
    expect(error.code).toBe('invalid-input')
    expect(error.field).toBe(field)
    expect(error.message).toMatch(/line break or control character/)
  })

  it('refuses a time zone with a line break inside it', () => {
    expect(eventError({ timezone: 'America/New_York\r\nX-INJECTED:1' }).field).toBe(
      'events[0].timezone',
    )
    expect(thrown(() => gen([], { timezone: 'UTC\r\nX-INJECTED:1' })).field).toBe('timezone')
  })

  it.each(['https://example.com/a b', 'not a url', '/events/42', 'example.com'])(
    'refuses the url %j',
    (url) => {
      expect(eventError({ url }).message).toMatch(/^events\[0\]\.url: must be an absolute URL/)
    },
  )

  it('writes a valid url verbatim', () => {
    expect(lineOf(eventLines({ url: 'https://example.com/r?a=1&b=2,3;c' }), 'URL')).toBe(
      'URL:https://example.com/r?a=1&b=2,3;c',
    )
  })

  it('escapes a line break in a custom prodId instead of writing it', () => {
    const ics = createProvider({ prodId: 'X\r\nMETHOD:CANCEL', now: () => new Date(0) }).generate({
      events: [],
    })
    expect(logicalLines(ics)).toContain('PRODID:X\\nMETHOD:CANCEL')
    expect(logicalLines(ics)).not.toContain('METHOD:CANCEL')
  })
})

describe('generate() folding at 75 UTF-8 octets', () => {
  const summaryLines = (summary: string): string[] => {
    const ics = gen([{ ...base, summary }])
    const physical = physicalLines(ics)
    const first = physical.findIndex((line) => line.startsWith('SUMMARY:'))
    let last = first
    while (physical[last + 1]?.startsWith(' ')) last++
    return physical.slice(first, last + 1)
  }

  it('folds a long ASCII value into full 75-octet lines', () => {
    const lines = summaryLines('x'.repeat(300))
    expect(lines.map(octets)).toEqual([75, 75, 75, 75, 12])
    expect(lines.slice(1).every((line) => line.startsWith(' ') && !line.startsWith('  '))).toBe(
      true,
    )
  })

  it.each([
    ['2-octet', 'é'.repeat(100), 2],
    ['3-octet', '€'.repeat(100), 3],
    ['4-octet', '🚀'.repeat(60), 4],
    ['mixed', 'Ünïcødé – 会議 🚀 '.repeat(12), 4],
  ])('never splits a %s character and packs each line', (_label, summary, widest) => {
    expect(LONE_SURROGATE.test('🚀'.slice(0, 1))).toBe(true)
    expect(LONE_SURROGATE.test('🚀'.slice(1))).toBe(true)
    const lines = summaryLines(summary)
    expect(lines.length).toBeGreaterThan(2)
    for (const line of lines) {
      expect(octets(line)).toBeLessThanOrEqual(75)
      expect(LONE_SURROGATE.test(line)).toBe(false)
      expect(Buffer.from(line, 'utf8').toString('utf8')).toBe(line)
    }
    for (const line of lines.slice(0, -1)) expect(octets(line)).toBeGreaterThan(75 - widest)
    expect(fixedProvider.parse(gen([{ ...base, summary }])).events[0]!.summary).toBe(summary)
  })

  it('packs 2-octet characters exactly', () => {
    // 'SUMMARY:' (8) + 33 × 2 = 74 (a 34th would make 76); then ' ' + 37 × 2 = 75; then ' ' + 30 × 2.
    expect(summaryLines('é'.repeat(100)).map(octets)).toEqual([74, 75, 61])
  })

  it('keeps every physical line of a large invite within 75 octets', () => {
    const ics = fixedProvider.generateInvite({
      ...meeting,
      summary: 'Quarterly planning — 会議室 🚀 '.repeat(8),
      description: 'Agenda; notes, links \\ and more\n'.repeat(20),
      location: 'Hauptstraße 1, 10115 Berlin — Raum „Müller“ '.repeat(4),
      organizer: { email: 'host@example.com', name: 'Dr. Ünïcødé "Host" '.repeat(6) },
      attendees: Array.from({ length: 5 }, (_, i) => ({
        email: `guest${i}@example.org`,
        name: `Gäst ${i} 🚀 `.repeat(9),
      })),
      timezone: 'America/Argentina/Buenos_Aires',
      alarms: [{ triggerMinutesBefore: 15, description: 'Bald geht’s los! '.repeat(10) }],
    })
    const physical = physicalLines(ics)
    expect(physical.filter((line) => octets(line) > 75)).toEqual([])
    expect(physical.some((line) => line.startsWith(' '))).toBe(true)
  })
})
