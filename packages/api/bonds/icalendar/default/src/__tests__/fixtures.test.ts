/**
 * Real-world exports (Google Calendar, Apple Calendar, Outlook with a custom
 * zone, an Exchange invitation) parse to the expected events, read the same
 * with CRLF or LF, and survive parse → generate → parse.
 *
 * @module
 */

import { readdirSync } from 'node:fs'

import { describe, expect, it } from 'vitest'

import type { ICalEvent, ICalParsedCalendar } from '@molecule/api-icalendar'

import { fixedProvider, loadFixture, physicalLines } from './helpers.js'

const EXPECTED: Record<string, ICalParsedCalendar> = {
  'google-calendar.ics': {
    prodId: '-//Google Inc//Google Calendar 70.9054//EN',
    name: 'Engineering',
    method: 'PUBLISH',
    events: [
      {
        uid: '4q2l9v1m8k7j6h5g4f3d2s1a0p@google.com',
        summary: 'Standup',
        start: '2026-05-12T09:00:00',
        end: '2026-05-12T09:15:00',
        timezone: 'America/Los_Angeles',
        rrule: 'FREQ=WEEKLY;WKST=SU;UNTIL=20261231T075959Z;BYDAY=MO,TU,WE,TH,FR',
        organizer: { email: 'c_1a2b3c4d5e6f@group.calendar.google.com', name: 'Engineering' },
        attendees: [
          {
            email: 'ada@example.com',
            name: 'Ada Lovelace',
            role: 'REQ-PARTICIPANT',
            partstat: 'ACCEPTED',
          },
          {
            email: 'grace@example.com',
            name: 'grace@example.com',
            role: 'REQ-PARTICIPANT',
            partstat: 'NEEDS-ACTION',
            rsvp: true,
          },
        ],
        description:
          'Daily standup.\n\nJoin with Google Meet: https://meet.google.com/abc-defg-hij\nAgenda: blockers, progress; plans',
        location: 'Room 4, Building B',
        sequence: 2,
        status: 'CONFIRMED',
        alarms: [
          { triggerMinutesBefore: 10, action: 'DISPLAY', description: 'This is an event reminder' },
        ],
        created: new Date('2026-04-30T18:00:00Z'),
        lastModified: new Date('2026-05-01T11:59:00Z'),
        stamp: new Date('2026-05-01T12:00:00Z'),
      },
      {
        uid: '7c9e6679f1c34d0a8e5b2a4d6e8f0a1b@google.com',
        summary: 'Office closed (Independence Day observed)',
        start: '2026-07-03',
        end: '2026-07-04',
        allDay: true,
        description: '',
        location: '',
        sequence: 0,
        status: 'CONFIRMED',
        created: new Date('2026-04-15T09:00:00Z'),
        lastModified: new Date('2026-04-15T09:00:00Z'),
        stamp: new Date('2026-05-01T12:00:00Z'),
      },
      {
        uid: '0f8fad5bd9cb469fa16570867728950e@google.com',
        summary: 'Launch review',
        start: new Date('2026-05-20T17:00:00Z'),
        end: new Date('2026-05-20T18:30:00Z'),
        description: 'Launch review — 会議室 🚀 bring the rollout checklist and the risk register',
        location: '',
        sequence: 1,
        status: 'TENTATIVE',
        // An EMAIL reminder on an event without an organizer comes back as DISPLAY.
        alarms: [
          {
            triggerMinutesBefore: 1440,
            action: 'DISPLAY',
            description: 'This is an event reminder',
          },
        ],
        created: new Date('2026-04-20T10:15:00Z'),
        lastModified: new Date('2026-04-21T08:00:00Z'),
        stamp: new Date('2026-05-01T12:00:00Z'),
      },
    ],
  },
  'apple-calendar.ics': {
    prodId: '-//Apple Inc.//macOS 15.1//EN',
    name: 'Home',
    events: [
      {
        uid: '3F2A1B6C-9D8E-4F7A-B1C2-D3E4F5A6B7C8',
        summary: 'Dinner at Café Müller 🍝',
        start: '2026-03-21T19:00:00',
        end: '2026-03-21T21:00:00',
        timezone: 'Europe/Berlin',
        location: 'Café Müller\nHauptstraße 1, 10115 Berlin',
        description: 'Tisch für vier reserviert. Bitte pünktlich – die Küche schließt um 22 Uhr.',
        url: 'https://example.com/reservations/123?party=4&time=19:00',
        sequence: 1,
        // The AUDIO reminder reads as DISPLAY; the ACTION:NONE placeholder is skipped.
        alarms: [{ triggerMinutesBefore: 30, action: 'DISPLAY' }],
        created: new Date('2026-03-10T08:15:00Z'),
        lastModified: new Date('2026-03-10T08:16:00Z'),
        stamp: new Date('2026-03-10T08:16:00Z'),
      },
      {
        uid: 'B1C2D3E4-F5A6-4B7C-8D9E-0F1A2B3C4D5E',
        summary: 'Lena’s Birthday',
        start: '2026-09-15',
        end: '2026-09-16',
        allDay: true,
        rrule: 'FREQ=YEARLY',
        categories: ['Family', 'Birthdays'],
        sequence: 0,
        alarms: [{ triggerMinutesBefore: 900, action: 'DISPLAY', description: 'Reminder' }],
        created: new Date('2025-09-01T12:00:00Z'),
        stamp: new Date('2025-09-01T12:00:00Z'),
      },
    ],
  },
  'outlook-custom-tz.ics': {
    prodId: '-//Microsoft Corporation//Outlook 16.0 MIMEDIR//EN',
    method: 'PUBLISH',
    events: [
      {
        uid: '040000008200E00074C5B7101A82E0080000000050F1B2C3D4E5DB01000000000000000010000000A1B2C3D4E5F60718293A4B5C6D7E8F90',
        summary: 'Vertragsunterzeichnung',
        // 10:00–11:30 at +01:00 (before the last Sunday of March).
        start: new Date('2026-03-20T09:00:00Z'),
        end: new Date('2026-03-20T10:30:00Z'),
        description: 'Bring the signed contract.\n',
        location: 'Büro Mitte',
        sequence: 0,
        alarms: [{ triggerMinutesBefore: 15, action: 'DISPLAY', description: 'Reminder' }],
        created: new Date('2026-02-10T09:15:00Z'),
        lastModified: new Date('2026-02-10T09:15:00Z'),
        stamp: new Date('2026-02-10T09:15:00Z'),
      },
      {
        uid: '040000008200E00074C5B7101A82E00800000000F0A1B2C3D4E5DB010000000000000000100000005A6B7C8D9E0F1A2B3C4D5E6F708192A3',
        summary: 'Wöchentliche Abstimmung',
        // 10:00–11:00 at +02:00 (after the switch on 2026-03-29).
        start: new Date('2026-04-02T08:00:00Z'),
        end: new Date('2026-04-02T09:00:00Z'),
        rrule: 'FREQ=WEEKLY;COUNT=6;BYDAY=TH',
        sequence: 0,
        created: new Date('2026-02-12T14:00:00Z'),
        lastModified: new Date('2026-02-12T14:00:00Z'),
        stamp: new Date('2026-02-12T14:00:00Z'),
      },
      {
        uid: '040000008200E00074C5B7101A82E00800000000C3D4E5F6A7B8DB01000000000000000010000000ABCDEF0123456789ABCDEF0123456789',
        summary: 'Ostermontag',
        start: '2026-04-06',
        end: '2026-04-07',
        allDay: true,
        sequence: 0,
        created: new Date('2026-02-12T14:05:00Z'),
        lastModified: new Date('2026-02-12T14:05:00Z'),
        stamp: new Date('2026-02-12T14:05:00Z'),
      },
    ],
  },
  'outlook-invite.ics': {
    prodId: 'Microsoft Exchange Server 2010',
    method: 'REQUEST',
    events: [
      {
        uid: '040000008200E00074C5B7101A82E00800000000A0C1D2E3F4A5DB0100000000000000001000000090B1C2D3E4F5A6B7C8D9E0F1A2B3C4D5',
        summary: 'Q3 Planning',
        start: '2026-06-15T10:00:00',
        end: '2026-06-15T11:30:00',
        timezone: 'America/Los_Angeles',
        organizer: { email: 'jane.doe@contoso.com', name: 'Jane Doe' },
        attendees: [
          {
            email: 'john.smith@contoso.com',
            name: 'John Smith',
            role: 'REQ-PARTICIPANT',
            partstat: 'NEEDS-ACTION',
            rsvp: true,
          },
          {
            email: 'alex.smith@contoso.com',
            name: 'Smith, Alex',
            role: 'OPT-PARTICIPANT',
            partstat: 'NEEDS-ACTION',
            rsvp: true,
          },
        ],
        description: `Let's review the Q3 plan.\n\n${'_'.repeat(80)}\nMicrosoft Teams meeting\nJoin on your computer or mobile app\n`,
        location: 'Conf Room 12 / Microsoft Teams Meeting',
        status: 'CONFIRMED',
        sequence: 0,
        alarms: [{ triggerMinutesBefore: 15, action: 'DISPLAY', description: 'REMINDER' }],
        stamp: new Date('2026-06-01T16:00:00Z'),
      },
    ],
  },
}

const FIXTURES = Object.keys(EXPECTED)

/**
 * What `parse(generate(event))` returns for a parsed event: `generate()`
 * gives a reminder without text the event summary (or "Reminder").
 *
 * @param event - A parsed event.
 * @returns The event as it reads back.
 */
function asRegenerated(event: ICalEvent): ICalEvent {
  if (!event.alarms) return event
  return {
    ...event,
    alarms: event.alarms.map((alarm) => ({
      ...alarm,
      description: alarm.description || event.summary || 'Reminder',
    })),
  }
}

const regenerate = (parsed: ICalParsedCalendar): string =>
  fixedProvider.generate({
    prodId: parsed.prodId,
    name: parsed.name,
    method: parsed.method,
    events: parsed.events,
  })

describe('fixtures', () => {
  it('has expectations for every file in src/__tests__/fixtures', () => {
    const files = readdirSync(new URL('./fixtures/', import.meta.url)).filter((file) =>
      file.endsWith('.ics'),
    )
    expect(files.sort()).toEqual([...FIXTURES].sort())
  })

  it.each(FIXTURES)('parses %s to the expected calendar', (name) => {
    expect(fixedProvider.parse(loadFixture(name))).toStrictEqual(EXPECTED[name])
  })

  it.each(FIXTURES)('parses %s the same with LF line endings', (name) => {
    expect(fixedProvider.parse(loadFixture(name, 'lf'))).toStrictEqual(EXPECTED[name])
  })

  it.each(FIXTURES)('regenerates every event of %s, and reads it back', (name) => {
    const parsed = fixedProvider.parse(loadFixture(name))
    const ics = regenerate(parsed)
    const reparsed = fixedProvider.parse(ics)
    expect(reparsed).toStrictEqual({ ...parsed, events: parsed.events.map(asRegenerated) })
    expect(regenerate(reparsed)).toBe(ics)
  })

  it.each(FIXTURES)('regenerates %s as strict RFC 5545 text', (name) => {
    const ics = regenerate(fixedProvider.parse(loadFixture(name)))
    const lines = physicalLines(ics)
    expect(lines.filter((line) => Buffer.byteLength(line, 'utf8') > 75)).toEqual([])
    expect(lines.filter((line) => line.startsWith('DTSTAMP:'))).toHaveLength(
      EXPECTED[name]!.events.length,
    )
    const used = new Set([...ics.matchAll(/;TZID=([^;:]+)[;:]/g)].map((match) => match[1]))
    const defined = new Set([...ics.matchAll(/\r\nTZID:([^\r]+)\r\n/g)].map((match) => match[1]))
    expect(defined).toEqual(used)
  })

  it('keeps the invitation an invitation when regenerated', () => {
    const parsed = fixedProvider.parse(loadFixture('outlook-invite.ics'))
    const ics = regenerate(parsed)
    expect(ics).toContain('\r\nMETHOD:REQUEST\r\n')
    expect(ics).toContain('\r\nDTSTART;TZID=America/Los_Angeles:20260615T100000\r\n')
    expect(
      fixedProvider.parse(fixedProvider.generateInvite(parsed.events[0]!, 'CANCEL')).events[0],
    ).toMatchObject({
      uid: parsed.events[0]!.uid,
      status: 'CANCELLED',
    })
  })
})
