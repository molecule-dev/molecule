/**
 * Tests for `parse()`: round-trip fidelity with `generate()`, line endings and
 * unfolding, parameter quoting, the time forms, reminders, leniency toward
 * real-world files, the guarantee that every parsed event can be generated
 * again, and errors on text that is not iCalendar.
 *
 * @module
 */

import { describe, expect, it } from 'vitest'

import type { ICalEvent, ICalParsedCalendar } from '@molecule/api-icalendar'

import { ICalendarError } from '../errors.js'
import { DEFAULT_PROD_ID } from '../types.js'
import { fixedProvider, NOW } from './helpers.js'

const parse = (ics: string): ICalParsedCalendar => fixedProvider.parse(ics)

const vcalendar = (...lines: string[]): string =>
  `${['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Test//Parser//EN', ...lines, 'END:VCALENDAR'].join('\r\n')}\r\n`

const vevent = (...props: string[]): string[] => ['BEGIN:VEVENT', ...props, 'END:VEVENT']

const parseEvent = (...props: string[]): ICalEvent => {
  const { events } = parse(vcalendar(...vevent('UID:e@example.com', ...props)))
  expect(events).toHaveLength(1)
  return events[0]!
}

const alarmsOf = (...props: string[]): ICalEvent['alarms'] => parseEvent(...props).alarms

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

const rich: ICalEvent = {
  uid: 'rich,uid;1@example.com',
  summary: 'Lunch, drinks; "quotes" \\ back — Café 🚀\nSecond line',
  start: '2026-05-01T10:00:00',
  end: '2026-05-01T11:30:00',
  timezone: 'Europe/Berlin',
  description: 'Agenda:\n\n1. Budget, costs; risks\n2. Hiring\t(tabbed)',
  location: 'Hauptstraße 1, 10115 Berlin',
  url: 'https://example.com/events/42?tab=details&x=1,2;3',
  organizer: { email: 'host@example.com', name: 'Smith, "Al" ^ Jr.' },
  attendees: [
    {
      email: 'a@example.org',
      name: 'Ann: Chair; Ops',
      role: 'CHAIR',
      partstat: 'ACCEPTED',
      rsvp: false,
    },
    { email: 'b@example.org', role: 'OPT-PARTICIPANT', partstat: 'TENTATIVE', rsvp: true },
    { email: 'c@example.org' },
  ],
  status: 'CONFIRMED',
  sequence: 4,
  rrule: 'FREQ=WEEKLY;BYDAY=MO,WE;UNTIL=20260630T215959Z',
  categories: ['Work', 'Budget, 2026', 'Q2;H1'],
  alarms: [
    { triggerMinutesBefore: 10, action: 'DISPLAY', description: 'Check notes' },
    { triggerMinutesBefore: 1440, action: 'EMAIL', description: 'Tomorrow: lunch' },
    { triggerMinutesBefore: -5, action: 'DISPLAY', description: 'Started' },
    { triggerMinutesBefore: 0, action: 'DISPLAY', description: 'Now' },
  ],
  created: new Date('2026-03-01T12:00:00Z'),
  lastModified: new Date('2026-03-02T12:00:00Z'),
  stamp: new Date('2026-03-03T12:00:00Z'),
}

describe('parse() round-trips generate()', () => {
  it('returns every field of a fully populated event unchanged', () => {
    const parsed = parse(fixedProvider.generate({ events: [rich] }))
    expect(parsed.events).toStrictEqual([rich])
  })

  it('returns each time form in the form it was given', () => {
    const parsed = parse(
      fixedProvider.generate({
        events: [
          {
            uid: 'instant@x',
            summary: 'Instant',
            start: new Date('2026-05-01T14:00:00Z'),
            end: new Date('2026-05-01T15:30:00Z'),
          },
          {
            uid: 'zoned@x',
            summary: 'Zoned',
            start: '2026-05-01T10:00:00',
            end: '2026-05-01T11:00:00',
            timezone: 'America/New_York',
          },
          {
            uid: 'floating@x',
            summary: 'Floating',
            start: '2026-05-01T10:00:00',
            durationMinutes: 45,
          },
          { uid: 'allday@x', summary: 'All day', start: '2026-05-01', end: '2026-05-03' },
          { uid: 'oneday@x', summary: 'One day', start: '2026-07-03', allDay: true },
          {
            uid: 'point@x',
            summary: 'Point',
            start: new Date('2026-05-01T09:00:00Z'),
            durationMinutes: 0,
          },
        ],
      }),
    )
    expect(parsed.events).toStrictEqual([
      {
        uid: 'instant@x',
        summary: 'Instant',
        start: new Date('2026-05-01T14:00:00Z'),
        end: new Date('2026-05-01T15:30:00Z'),
        stamp: NOW,
      },
      {
        uid: 'zoned@x',
        summary: 'Zoned',
        start: '2026-05-01T10:00:00',
        end: '2026-05-01T11:00:00',
        timezone: 'America/New_York',
        stamp: NOW,
      },
      {
        uid: 'floating@x',
        summary: 'Floating',
        start: '2026-05-01T10:00:00',
        durationMinutes: 45,
        stamp: NOW,
      },
      {
        uid: 'allday@x',
        summary: 'All day',
        start: '2026-05-01',
        end: '2026-05-03',
        allDay: true,
        stamp: NOW,
      },
      { uid: 'oneday@x', summary: 'One day', start: '2026-07-03', allDay: true, stamp: NOW },
      {
        uid: 'point@x',
        summary: 'Point',
        start: new Date('2026-05-01T09:00:00Z'),
        durationMinutes: 0,
        stamp: NOW,
      },
    ])
  })

  it('returns the calendar properties', () => {
    const parsed = parse(
      fixedProvider.generate({ name: 'Team, Q2', method: 'PUBLISH', timezone: 'UTC', events: [] }),
    )
    expect(parsed).toStrictEqual({
      prodId: DEFAULT_PROD_ID,
      name: 'Team, Q2',
      method: 'PUBLISH',
      events: [],
    })
  })

  it('reads a floating time in the calendar time zone it was generated with', () => {
    const parsed = parse(
      fixedProvider.generate({
        timezone: 'Asia/Tokyo',
        events: [{ uid: 'a@x', summary: 'A', start: '2026-05-01T10:00:00' }],
      }),
    )
    expect(parsed.events[0]).toMatchObject({ start: '2026-05-01T10:00:00', timezone: 'Asia/Tokyo' })
  })

  it('reads an invitation and a cancellation', () => {
    const meeting: ICalEvent = {
      uid: 'booking-981@example.com',
      summary: 'Intro call',
      start: new Date('2026-05-04T15:00:00Z'),
      durationMinutes: 30,
      organizer: { email: 'host@example.com', name: 'Host' },
      attendees: [{ email: 'guest@example.org', name: 'Guest' }],
    }
    const invite = parse(fixedProvider.generateInvite(meeting))
    expect(invite.method).toBe('REQUEST')
    expect(invite.events).toStrictEqual([
      {
        ...meeting,
        sequence: 0,
        stamp: NOW,
        attendees: [
          {
            email: 'guest@example.org',
            name: 'Guest',
            role: 'REQ-PARTICIPANT',
            partstat: 'NEEDS-ACTION',
            rsvp: true,
          },
        ],
      },
    ])
    const cancel = parse(fixedProvider.generateInvite({ ...meeting, sequence: 1 }, 'CANCEL'))
    expect(cancel.method).toBe('CANCEL')
    expect(cancel.events[0]).toMatchObject({ uid: meeting.uid, status: 'CANCELLED', sequence: 1 })
  })

  it('normalizes CR and CRLF in text to LF', () => {
    const parsed = parse(
      fixedProvider.generate({ events: [{ ...rich, description: 'a\r\nb\rc\u2028d' }] }),
    )
    expect(parsed.events[0]!.description).toBe('a\nb\nc\nd')
  })

  it('round-trips a generated calendar a second time byte for byte', () => {
    const first = fixedProvider.generate({ name: 'Team', events: [rich] })
    expect(fixedProvider.generate({ name: 'Team', events: parse(first).events })).toBe(first)
  })
})

describe('parse() line endings and unfolding', () => {
  const crlf = fixedProvider.generate({ name: 'Team', events: [rich] })
  const expected = parse(crlf)

  it('folds the generated text (so the variants below exercise unfolding)', () => {
    expect(crlf).toContain('\r\n ')
  })

  it.each([
    ['LF', crlf.replace(/\r\n/g, '\n')],
    ['CR', crlf.replace(/\r\n/g, '\r')],
    [
      'mixed',
      crlf
        .split('\r\n')
        .map((line, i) => `${line}${i % 2 ? '\n' : '\r\n'}`)
        .join(''),
    ],
    ['tab folding', crlf.replace(/\r\n /g, '\r\n\t')],
    ['a byte-order mark', `\uFEFF${crlf}`],
    ['blank lines', crlf.replace(/\r\n/g, '\r\n\r\n')],
    ['no final line break', crlf.slice(0, -2)],
  ])('reads the same calendar with %s', (_label, variant) => {
    expect(parse(variant)).toStrictEqual(expected)
  })

  it('drops exactly one whitespace character per continuation', () => {
    expect(parseEvent('DTSTART:20260501T140000Z', 'SUMMARY:one', '  two', '\t three').summary).toBe(
      'one two three',
    )
  })

  it('unfolds inside parameter values and names', () => {
    const event = parseEvent(
      'DTSTART:20260501T140000Z',
      'ORGANIZER;C',
      ' N="Doe, Ja',
      ' ne":mail',
      ' to:jane@example.com',
    )
    expect(event.organizer).toStrictEqual({ email: 'jane@example.com', name: 'Doe, Jane' })
  })
})

describe('parse() parameter quoting', () => {
  it('keeps ; : , inside quoted values and decodes RFC 6868 escapes', () => {
    const event = parseEvent(
      'DTSTART;TZID="America/New_York":20260501T100000',
      'ORGANIZER;CN="Doe, Jane: Chair; Ops":mailto:jane@example.com',
      `ATTENDEE;CN="Caret ^^ and ^'quote^' and^nline";ROLE=chair;PARTSTAT=accepted;RSVP=true:MAILTO:a@example.com`,
      'ATTENDEE;CN=Plain Name;X-UNKNOWN="x,y:z";DELEGATED-FROM="mailto:x@example.com","mailto:y@example.com":mailto:b@example.com',
    )
    expect(event.timezone).toBe('America/New_York')
    expect(event.organizer).toStrictEqual({
      email: 'jane@example.com',
      name: 'Doe, Jane: Chair; Ops',
    })
    expect(event.attendees).toStrictEqual([
      {
        email: 'a@example.com',
        name: 'Caret ^ and "quote" and\nline',
        role: 'CHAIR',
        partstat: 'ACCEPTED',
        rsvp: true,
      },
      { email: 'b@example.com', name: 'Plain Name' },
    ])
  })

  it('skips a line whose quoted parameter never closes', () => {
    const event = parseEvent(
      'DTSTART:20260501T140000Z',
      'ATTENDEE;CN="Broken:mailto:broken@example.com',
      'ATTENDEE:mailto:ok@example.com',
    )
    expect(event.attendees).toStrictEqual([{ email: 'ok@example.com' }])
  })

  it('ignores parameter values it does not know', () => {
    const event = parseEvent(
      'DTSTART:20260501T140000Z',
      'ATTENDEE;ROLE=BOSS;PARTSTAT=DELEGATED;RSVP=maybe:mailto:a@example.com',
    )
    expect(event.attendees).toStrictEqual([{ email: 'a@example.com' }])
  })

  it('reads lower-case names, values and components', () => {
    const parsed = parse(
      [
        'begin:vcalendar',
        'prodid:-//lower//EN',
        'method:request',
        'begin:vevent',
        'uid:lower@example.com',
        'dtstart;value=date:20260501',
        'summary:Lower',
        'status:tentative',
        'end:vevent',
        'end:vcalendar',
      ].join('\n'),
    )
    expect(parsed).toStrictEqual({
      prodId: '-//lower//EN',
      method: 'REQUEST',
      events: [
        {
          uid: 'lower@example.com',
          summary: 'Lower',
          start: '2026-05-01',
          allDay: true,
          status: 'TENTATIVE',
        },
      ],
    })
  })
})

describe('parse() time forms', () => {
  it.each([
    [['DTSTART:20260501T140000Z'], { start: new Date('2026-05-01T14:00:00Z') }],
    [['DTSTART:20260501t140000z'], { start: new Date('2026-05-01T14:00:00Z') }],
    [
      ['DTSTART;TZID=America/New_York:20260501T100000'],
      { start: '2026-05-01T10:00:00', timezone: 'America/New_York' },
    ],
    [
      ['DTSTART;TZID=/mozilla.org/20070129_1/America/New_York:20260501T100000'],
      { start: '2026-05-01T10:00:00', timezone: 'America/New_York' },
    ],
    [
      ['DTSTART;TZID=Pacific Standard Time:20260501T100000'],
      { start: '2026-05-01T10:00:00', timezone: 'America/Los_Angeles' },
    ],
    [['DTSTART;TZID=Etc/UTC:20260501T100000'], { start: new Date('2026-05-01T10:00:00Z') }],
    [['DTSTART;TZID=Nowhere/Unknown:20260501T100000'], { start: '2026-05-01T10:00:00' }],
    [['DTSTART:20260501T100000'], { start: '2026-05-01T10:00:00' }],
    [['DTSTART;VALUE=DATE:20260501'], { start: '2026-05-01', allDay: true }],
    [['DTSTART:20260501'], { start: '2026-05-01', allDay: true }],
    [['DTSTART;VALUE=DATE-TIME:20260501T140000Z'], { start: new Date('2026-05-01T14:00:00Z') }],
  ])('reads %j', (props, expected) => {
    const event = parseEvent(...props)
    const { uid: _uid, summary: _summary, ...times } = event
    expect(times).toStrictEqual(expected)
  })

  it('reads a time in a custom VTIMEZONE as a UTC Date', () => {
    const parsed = parse(
      vcalendar(
        'BEGIN:VTIMEZONE',
        'TZID:Office Time',
        'BEGIN:STANDARD',
        'DTSTART:19700101T000000',
        'TZOFFSETFROM:+0530',
        'TZOFFSETTO:+0530',
        'END:STANDARD',
        'END:VTIMEZONE',
        ...vevent(
          'UID:c@x',
          'DTSTART;TZID=Office Time:20260501T100000',
          'DTEND;TZID="Office Time":20260501T113000',
        ),
      ),
    )
    expect(parsed.events[0]).toMatchObject({
      start: new Date('2026-05-01T04:30:00Z'),
      end: new Date('2026-05-01T06:00:00Z'),
    })
    expect(parsed.events[0]!.timezone).toBeUndefined()
  })

  it('prefers the IANA zone a TZID names over the file VTIMEZONE', () => {
    const parsed = parse(
      vcalendar(
        'BEGIN:VTIMEZONE',
        'TZID:Europe/Berlin',
        'BEGIN:STANDARD',
        'DTSTART:19700101T000000',
        'TZOFFSETFROM:+0900',
        'TZOFFSETTO:+0900',
        'END:STANDARD',
        'END:VTIMEZONE',
        ...vevent('UID:b@x', 'DTSTART;TZID=Europe/Berlin:20260501T100000'),
      ),
    )
    expect(parsed.events[0]).toMatchObject({
      start: '2026-05-01T10:00:00',
      timezone: 'Europe/Berlin',
    })
  })

  it('reads floating times in X-WR-TIMEZONE but not timestamps', () => {
    const parsed = parse(
      vcalendar(
        'X-WR-TIMEZONE:Europe/Berlin',
        ...vevent(
          'UID:f@x',
          'DTSTART:20260501T100000',
          'DTSTAMP:20260401T080000',
          'CREATED:20260301T080000',
        ),
      ),
    )
    expect(parsed.events[0]).toStrictEqual({
      uid: 'f@x',
      summary: '',
      start: '2026-05-01T10:00:00',
      timezone: 'Europe/Berlin',
      stamp: new Date('2026-04-01T08:00:00Z'),
      created: new Date('2026-03-01T08:00:00Z'),
    })
  })

  it('reads floating times in a UTC X-WR-TIMEZONE as Dates', () => {
    const parsed = parse(
      vcalendar('X-WR-TIMEZONE:UTC', ...vevent('UID:u@x', 'DTSTART:20260501T100000')),
    )
    expect(parsed.events[0]!.start).toStrictEqual(new Date('2026-05-01T10:00:00Z'))
  })

  it.each([
    [
      ['DTSTART;TZID=America/New_York:20260501T100000', 'DTEND:20260501T153000Z'],
      { end: '2026-05-01T11:30:00', timezone: 'America/New_York' },
    ],
    [
      ['DTSTART;TZID=America/New_York:20260501T100000', 'DTEND;TZID=Europe/Berlin:20260501T180000'],
      { end: '2026-05-01T12:00:00', timezone: 'America/New_York' },
    ],
    [
      ['DTSTART;TZID=America/New_York:20260501T100000', 'DTEND:20260501T113000'],
      { end: '2026-05-01T11:30:00', timezone: 'America/New_York' },
    ],
    [
      ['DTSTART:20260501T140000Z', 'DTEND;TZID=America/New_York:20260501T113000'],
      { end: new Date('2026-05-01T15:30:00Z') },
    ],
    [
      ['DTSTART:20260501T140000Z', 'DTEND:20260501T153000'],
      { end: new Date('2026-05-01T15:30:00Z') },
    ],
    [
      ['DTSTART:20260501T100000', 'DTEND;TZID=America/New_York:20260501T113000'],
      { end: '2026-05-01T11:30:00' },
    ],
  ])('brings the end of %j into the start form', (props, expected) => {
    expect(parseEvent(...props)).toMatchObject(expected)
  })

  it.each([
    [['DTSTART:20260501T140000Z', 'DTEND:20260501T130000Z']],
    [['DTSTART:20260501T140000Z', 'DTEND:20260501T140000Z']],
    [['DTSTART;VALUE=DATE:20260501', 'DTEND;VALUE=DATE:20260501']],
    [['DTSTART:20260501T140000Z', 'DTEND;VALUE=DATE:20260502']],
    [['DTSTART;VALUE=DATE:20260501', 'DTEND:20260502T000000Z']],
    [['DTSTART:20260501T100000', 'DTEND:20260501T120000Z']],
    [['DTSTART:20260501T140000Z', 'DTEND:not-a-time', 'DURATION:PT1H']],
  ])('drops an end that is not after the start, or cannot be related to it: %j', (props) => {
    const event = parseEvent(...props)
    expect(event.end).toBeUndefined()
    expect(event.durationMinutes).toBeUndefined()
  })

  it.each([
    [['DTSTART:20260501T140000Z', 'DURATION:PT1H30M'], 90],
    [['DTSTART:20260501T140000Z', 'DURATION:PT0S'], 0],
    [['DTSTART:20260501T140000Z', 'DURATION:-PT0S'], 0],
    [['DTSTART:20260501T140000Z', 'DURATION:PT90S'], 1.5],
    [['DTSTART;VALUE=DATE:20260501', 'DURATION:P2D'], 2880],
    [['DTSTART;VALUE=DATE:20260501', 'DURATION:P1W'], 10080],
  ])('reads %j as durationMinutes %j', (props, minutes) => {
    expect(parseEvent(...props).durationMinutes).toBe(minutes)
  })

  it.each([
    [['DTSTART:20260501T140000Z', 'DURATION:-PT1H']],
    [['DTSTART:20260501T140000Z', 'DURATION:1 hour']],
    [['DTSTART;VALUE=DATE:20260501', 'DURATION:PT1H']],
    [['DTSTART;VALUE=DATE:20260501', 'DURATION:P0D']],
  ])('ignores the duration of %j', (props) => {
    expect(parseEvent(...props).durationMinutes).toBeUndefined()
  })
})

describe('parse() reminders', () => {
  const start = 'DTSTART:20260501T140000Z'

  it.each([
    [['TRIGGER:-PT15M'], 15],
    [['TRIGGER:-P1D'], 1440],
    [['TRIGGER:-P0DT0H10M0S'], 10],
    [['TRIGGER:PT10M'], -10],
    [['TRIGGER;RELATED=START:-PT15M'], 15],
    [['TRIGGER;VALUE=DATE-TIME:20260501T133000Z'], 30],
    [['TRIGGER:20260501T133000Z'], 30],
  ])('reads %j as %j minutes before', (lines, minutes) => {
    const alarms = alarmsOf(start, 'BEGIN:VALARM', 'ACTION:DISPLAY', ...lines, 'END:VALARM')
    expect(alarms).toStrictEqual([{ triggerMinutesBefore: minutes, action: 'DISPLAY' }])
  })

  it.each(['TRIGGER:PT0S', 'TRIGGER:-PT0S', 'TRIGGER:-P0D'])(
    'reads %j as 0, never -0',
    (trigger) => {
      const alarms = alarmsOf(start, 'BEGIN:VALARM', 'ACTION:DISPLAY', trigger, 'END:VALARM')
      expect(alarms![0]!.triggerMinutesBefore).toBe(0)
    },
  )

  it.each([
    [['DTEND:20260501T150000Z'], -55],
    [['DURATION:PT30M'], -25],
    [[], 5],
  ])('measures a RELATED=END trigger from the end of an event with %j', (endLines, minutes) => {
    const alarms = alarmsOf(
      start,
      ...endLines,
      'BEGIN:VALARM',
      'ACTION:DISPLAY',
      'TRIGGER;RELATED=END:-PT5M',
      'END:VALARM',
    )
    expect(alarms![0]!.triggerMinutesBefore).toBe(minutes)
  })

  it('measures a RELATED=END trigger from the end of the day of an all-day event without an end', () => {
    const alarms = alarmsOf(
      'DTSTART;VALUE=DATE:20260501',
      'BEGIN:VALARM',
      'ACTION:DISPLAY',
      'TRIGGER;RELATED=END:-PT1H',
      'END:VALARM',
    )
    expect(alarms![0]!.triggerMinutesBefore).toBe(-1380)
  })

  it('keeps the description and reads AUDIO as DISPLAY', () => {
    const alarms = alarmsOf(
      start,
      'BEGIN:VALARM',
      'ACTION:AUDIO',
      'TRIGGER:-PT5M',
      'ATTACH;VALUE=URI:Chord',
      'END:VALARM',
      'BEGIN:VALARM',
      'ACTION:display',
      'TRIGGER:-PT1M',
      'DESCRIPTION:Go\\, now',
      'END:VALARM',
    )
    expect(alarms).toStrictEqual([
      { triggerMinutesBefore: 5, action: 'DISPLAY' },
      { triggerMinutesBefore: 1, action: 'DISPLAY', description: 'Go, now' },
    ])
  })

  it('keeps an EMAIL reminder when the event has an organizer', () => {
    const alarms = alarmsOf(
      start,
      'ORGANIZER:mailto:host@example.com',
      'BEGIN:VALARM',
      'ACTION:EMAIL',
      'TRIGGER:-P1D',
      'SUMMARY:Tomorrow',
      'DESCRIPTION:Bring notes',
      'ATTENDEE:mailto:someone@example.com',
      'END:VALARM',
    )
    expect(alarms).toStrictEqual([
      { triggerMinutesBefore: 1440, action: 'EMAIL', description: 'Bring notes' },
    ])
  })

  it('reads an EMAIL reminder on an event without an organizer as DISPLAY, which generate() accepts', () => {
    const event = parseEvent(
      start,
      'BEGIN:VALARM',
      'ACTION:EMAIL',
      'TRIGGER:-P1D',
      'DESCRIPTION:Bring notes',
      'END:VALARM',
    )
    expect(event.alarms).toStrictEqual([
      { triggerMinutesBefore: 1440, action: 'DISPLAY', description: 'Bring notes' },
    ])
    expect(() => fixedProvider.generate({ events: [event] })).not.toThrow()
  })

  it.each([
    [['ACTION:NONE', 'TRIGGER:-PT5M']],
    [['ACTION:PROCEDURE', 'TRIGGER:-PT5M']],
    [['TRIGGER:-PT5M']],
    [['ACTION:DISPLAY']],
    [['ACTION:DISPLAY', 'TRIGGER:soon']],
    [['ACTION:DISPLAY', 'TRIGGER;VALUE=DATE-TIME:garbage']],
  ])('skips the reminder %j', (lines) => {
    expect(alarmsOf(start, 'BEGIN:VALARM', ...lines, 'END:VALARM')).toBeUndefined()
  })

  it('skips an absolute trigger on a floating event (no instant to relate it to)', () => {
    const alarms = alarmsOf(
      'DTSTART:20260501T100000',
      'BEGIN:VALARM',
      'ACTION:DISPLAY',
      'TRIGGER;VALUE=DATE-TIME:20260501T093000Z',
      'END:VALARM',
    )
    expect(alarms).toBeUndefined()
  })
})

describe('parse() recurrence rules', () => {
  it.each([
    [
      ['DTSTART:20260501T140000Z', 'RRULE:freq=weekly;byday=mo,we;count=4'],
      'FREQ=WEEKLY;BYDAY=MO,WE;COUNT=4',
    ],
    [
      ['DTSTART;VALUE=DATE:20260501', 'RRULE:FREQ=DAILY;UNTIL=20260510'],
      'FREQ=DAILY;UNTIL=20260510',
    ],
    [
      ['DTSTART;VALUE=DATE:20260501', 'RRULE:FREQ=DAILY;UNTIL=20260510T000000Z'],
      'FREQ=DAILY;UNTIL=20260510',
    ],
    [
      ['DTSTART;VALUE=DATE:20260501', 'RRULE:FREQ=DAILY;UNTIL=20260510T235959'],
      'FREQ=DAILY;UNTIL=20260510',
    ],
    [
      ['DTSTART:20260501T140000Z', 'RRULE:FREQ=DAILY;UNTIL=20260510'],
      'FREQ=DAILY;UNTIL=20260510T235959Z',
    ],
    [
      ['DTSTART:20260501T140000Z', 'RRULE:FREQ=DAILY;UNTIL=20260510T140000'],
      'FREQ=DAILY;UNTIL=20260510T140000Z',
    ],
    [
      ['DTSTART;TZID=America/New_York:20260501T100000', 'RRULE:FREQ=DAILY;UNTIL=20260510'],
      'FREQ=DAILY;UNTIL=20260511T035959Z',
    ],
    [
      ['DTSTART;TZID=America/New_York:20260501T100000', 'RRULE:FREQ=DAILY;UNTIL=20260510T100000'],
      'FREQ=DAILY;UNTIL=20260510T140000Z',
    ],
    [
      ['DTSTART;TZID=America/New_York:20260501T100000', 'RRULE:FREQ=DAILY;UNTIL=20260510T140000Z'],
      'FREQ=DAILY;UNTIL=20260510T140000Z',
    ],
    [
      ['DTSTART:20260501T100000', 'RRULE:FREQ=DAILY;UNTIL=20260510T100000Z'],
      'FREQ=DAILY;UNTIL=20260510T100000',
    ],
    [
      ['DTSTART:20260501T100000', 'RRULE:FREQ=DAILY;UNTIL=20260510'],
      'FREQ=DAILY;UNTIL=20260510T235959',
    ],
  ])('reads %j as %s, with UNTIL in the start form', (props, rrule) => {
    const event = parseEvent(...props)
    expect(event.rrule).toBe(rrule)
    expect(() => fixedProvider.generate({ events: [event] })).not.toThrow()
  })

  it.each([
    'RRULE:FREQ=SOMETIMES',
    'RRULE:COUNT=3',
    'RRULE:FREQ=DAILY;X-EXTENSION=1',
    'RRULE:FREQ=DAILY;UNTIL=20260231',
    'RRULE:FREQ=DAILY;COUNT=2;UNTIL=20260510',
    'RRULE:',
  ])('drops %j, which generate() could not write', (line) => {
    expect(parseEvent('DTSTART:20260501T140000Z', line).rrule).toBeUndefined()
  })
})

describe('parse() leniency', () => {
  it('reads a file whose components are never closed', () => {
    const parsed = parse(
      'BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:open@example.com\r\nDTSTART:20260501T140000Z\r\nSUMMARY:Open',
    )
    expect(parsed.events).toStrictEqual([
      { uid: 'open@example.com', summary: 'Open', start: new Date('2026-05-01T14:00:00Z') },
    ])
  })

  it('ignores END lines with no open component, malformed lines and unknown properties', () => {
    const event = parseEvent(
      'DTSTART:20260501T140000Z',
      'END:VTODO',
      'GARBAGE LINE WITHOUT A COLON',
      ':no-name',
      'X-CUSTOM;X-PARAM=1:anything',
      'SUMMARY:Still here',
    )
    expect(event).toStrictEqual({
      uid: 'e@example.com',
      summary: 'Still here',
      start: new Date('2026-05-01T14:00:00Z'),
    })
  })

  it('skips events without a readable DTSTART and components that are not events', () => {
    const parsed = parse(
      vcalendar(
        ...vevent('UID:no-start@x', 'SUMMARY:No start'),
        ...vevent('UID:bad-start@x', 'DTSTART:tomorrow'),
        ...vevent('UID:iso-start@x', 'DTSTART;VALUE=DATE:2026-05-01'),
        'BEGIN:VTODO',
        'UID:todo@x',
        'DTSTART:20260501T140000Z',
        'END:VTODO',
        'BEGIN:X-WRAPPER',
        ...vevent('UID:nested@x', 'DTSTART:20260501T140000Z'),
        'END:X-WRAPPER',
        ...vevent('UID:ok@x', 'DTSTART:20260501T140000Z'),
      ),
    )
    expect(parsed.events.map((event) => event.uid)).toEqual(['ok@x'])
  })

  it('reads calendar properties from the first VCALENDAR and events from all of them', () => {
    const text =
      vcalendar('NAME:First', 'METHOD:PUBLISH', ...vevent('UID:1@x', 'DTSTART:20260501T140000Z')) +
      vcalendar('NAME:Second', 'METHOD:CANCEL', ...vevent('UID:2@x', 'DTSTART:20260502T140000Z'))
    const parsed = parse(text)
    expect(parsed.name).toBe('First')
    expect(parsed.method).toBe('PUBLISH')
    expect(parsed.events.map((event) => event.uid)).toEqual(['1@x', '2@x'])
  })

  it('prefers NAME over X-WR-CALNAME and unescapes both', () => {
    expect(parse(vcalendar('X-WR-CALNAME:Old\\, name', 'NAME:New\\; name')).name).toBe('New; name')
    expect(parse(vcalendar('X-WR-CALNAME:Old\\, name')).name).toBe('Old, name')
  })

  it('leaves out calendar properties that are missing or unknown', () => {
    const parsed = parse('BEGIN:VCALENDAR\r\nMETHOD:PUBLISHED\r\nEND:VCALENDAR\r\n')
    expect(parsed).toStrictEqual({ events: [] })
  })

  it('gives an event without a UID a stable synthetic one', () => {
    const text = vcalendar(
      ...vevent('DTSTART:20260501T140000Z', 'SUMMARY:A'),
      ...vevent('DTSTART:20260502T140000Z', 'SUMMARY:B'),
      ...vevent('UID:   ', 'DTSTART:20260503T140000Z', 'SUMMARY:C'),
    )
    const [a, b, c] = parse(text).events
    expect(a!.uid).toMatch(/^missing-uid-[0-9a-f]{32}$/)
    expect(c!.uid).toMatch(/^missing-uid-[0-9a-f]{32}$/)
    expect(new Set([a!.uid, b!.uid, c!.uid]).size).toBe(3)
    expect(parse(text).events[0]!.uid).toBe(a!.uid)
    expect(parse(text.replace(/\r\n/g, '\n')).events[0]!.uid).toBe(a!.uid)
  })

  it('keeps escaped line breaks as text, never as new properties', () => {
    const parsed = parse(
      vcalendar(
        ...vevent(
          'UID:i@x',
          'DTSTART:20260501T140000Z',
          'SUMMARY:Hi\\nEND:VEVENT\\nBEGIN:VEVENT\\nUID:forged',
        ),
      ),
    )
    expect(parsed.events).toHaveLength(1)
    expect(parsed.events[0]!.summary).toBe('Hi\nEND:VEVENT\nBEGIN:VEVENT\nUID:forged')
  })

  it('merges CATEGORIES lines and splits on unescaped commas', () => {
    expect(
      parseEvent('DTSTART:20260501T140000Z', 'CATEGORIES:A,B\\,C', 'CATEGORIES:D,,').categories,
    ).toEqual(['A', 'B,C', 'D'])
  })

  it('returns an empty description and location when the file has them empty', () => {
    expect(parseEvent('DTSTART:20260501T140000Z', 'DESCRIPTION:', 'LOCATION:')).toMatchObject({
      description: '',
      location: '',
    })
  })
})

describe('parse() returns only what generate() accepts back', () => {
  const junk = [
    'DTSTART:20260501T140000Z',
    'SUMMARY:Junk',
    'STATUS:MAYBE',
    'SEQUENCE:abc',
    'ORGANIZER:mailto:nobody',
    'ATTENDEE:mailto:no-at-sign',
    'ATTENDEE:mailto:a b@example.com',
    'ATTENDEE:mailto:<a@example.com>',
    'ATTENDEE:mailto:a@b@example.com',
    'URL:www.example.com/no-scheme',
    'RRULE:FREQ=DAILY;FOO=1',
  ]

  it('leaves out values it cannot write', () => {
    expect(parseEvent(...junk)).toStrictEqual({
      uid: 'e@example.com',
      summary: 'Junk',
      start: new Date('2026-05-01T14:00:00Z'),
    })
  })

  it.each([
    ['SEQUENCE:-1', undefined],
    ['SEQUENCE:12345678901', undefined],
    ['SEQUENCE:2147483648', undefined],
    ['SEQUENCE:2147483647', 2_147_483_647],
    ['SEQUENCE: 7 ', 7],
  ])('reads %j as sequence %j', (line, sequence) => {
    expect(parseEvent('DTSTART:20260501T140000Z', line).sequence).toBe(sequence)
  })

  it.each([
    ['URL;VALUE=URI: https://example.com/e?a=1 ', 'https://example.com/e?a=1'],
    ['URL:webcal://example.com/feed.ics', 'webcal://example.com/feed.ics'],
    ['URL:', undefined],
    ['URL:www.example.com', undefined],
    ['URL:/events/42', undefined],
    ['URL:https://example.com/a b', undefined],
  ])('reads %j as url %j', (line, url) => {
    expect(parseEvent('DTSTART:20260501T140000Z', line).url).toBe(url)
  })

  it('drops control characters from the uid', () => {
    const { events } = parse(
      vcalendar(...vevent('UID:abc\\ndef\u0007@example.com', 'DTSTART:20260501T140000Z')),
    )
    expect(events[0]!.uid).toBe('abcdef@example.com')
  })

  it('generates every event of a hostile, sloppy file without throwing', () => {
    const parsed = parse(
      vcalendar(
        'X-WR-TIMEZONE:Europe/Berlin',
        ...vevent(
          ...junk.slice(1),
          'UID:junk@x',
          'DTSTART:20260501T100000',
          'DTEND:20260501T100000',
        ),
        ...vevent(
          'UID:allday@x',
          'DTSTART;VALUE=DATE:20260501',
          'DTEND;VALUE=DATE:20260501',
          'RRULE:FREQ=WEEKLY;UNTIL=20260601T000000Z',
          'BEGIN:VALARM',
          'ACTION:EMAIL',
          'TRIGGER;RELATED=END:-PT1H',
          'DESCRIPTION:Wake up',
          'END:VALARM',
        ),
        ...vevent(
          'UID:dur@x',
          'DTSTART;VALUE=DATE:20260501',
          'DURATION:PT5H',
          'SEQUENCE:99999999999',
        ),
        ...vevent(
          'UID:ctl\\n@x',
          'DTSTART;TZID=Pacific Standard Time:20260501T100000',
          'RRULE:FREQ=DAILY;UNTIL=20260510',
        ),
      ),
    )
    expect(parsed.events).toHaveLength(4)
    const ics = fixedProvider.generate({ events: parsed.events })
    expect(parse(ics).events).toStrictEqual(
      parsed.events.map((event) => ({ ...event, stamp: event.stamp ?? NOW })),
    )
  })
})

describe('parse() errors', () => {
  it.each([
    '',
    'hello world',
    'BEGIN:VCARD\r\nVERSION:4.0\r\nFN:Jane\r\nEND:VCARD\r\n',
    'BEGIN:VEVENT\r\nUID:x\r\nDTSTART:20260501T140000Z\r\nEND:VEVENT\r\n',
    '<html><body>BEGIN:VCALENDAR</body></html>',
    '{"events":[]}',
  ])('throws invalid-ics for %j', (text) => {
    const error = thrown(() => parse(text))
    expect(error.code).toBe('invalid-ics')
    expect(error.message).toBe('Not an iCalendar file: it contains no BEGIN:VCALENDAR.')
    expect(error.field).toBeUndefined()
  })

  it.each([undefined, null, 42, {}, ['BEGIN:VCALENDAR']])(
    'throws invalid-ics for the non-string %j',
    (value) => {
      const error = thrown(() => parse(value as unknown as string))
      expect(error.code).toBe('invalid-ics')
      expect(error.message).toBe('parse() needs the .ics file contents as a string.')
    },
  )

  it('reads a large file in one pass', () => {
    const events = Array.from({ length: 2000 }, (_, i) =>
      vevent(
        `UID:${i}@x`,
        `DTSTART:2026${String((i % 12) + 1).padStart(2, '0')}01T100000Z`,
        `SUMMARY:Event ${i}`,
      ),
    ).flat()
    const parsed = parse(vcalendar(...events))
    expect(parsed.events).toHaveLength(2000)
    expect(parsed.events[1999]).toMatchObject({ uid: '1999@x', summary: 'Event 1999' })
  })
})
