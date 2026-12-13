import { text as readStdin } from 'node:stream/consumers'
import { bond } from '@molecule/api-bond'
import * as googleCal from '@molecule/api-calendar-google'
import * as msCal from '@molecule/api-calendar-microsoft'

bond('logger', { trace() {}, debug() {}, info() {}, warn() {}, error() {} })

const { baseUrl } = JSON.parse(await readStdin(process.stdin))

async function capture(fn) {
  try {
    return { value: await fn() }
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) }
  }
}

// ---------- 1. Google Calendar ----------
const google = googleCal.createProvider({
  clientId: 'g-client-id',
  clientSecret: 'g-client-secret',
  apiBaseUrl: `${baseUrl}/google`,
  tokenUrl: `${baseUrl}/google-token`,
})
const googleNoClient = googleCal.createProvider({
  clientId: '',
  clientSecret: '',
  apiBaseUrl: `${baseUrl}/google`,
  tokenUrl: `${baseUrl}/google-token`,
})

const gCreds = { accessToken: 'valid-g-token', refreshToken: 'g-refresh-1' }

const googleResult = {
  listCalendars: await capture(() => google.listCalendars(gCreds)),
  listEvents: await capture(() =>
    google.listEvents(gCreds, 'alice@example.com', {
      timeMin: '2026-05-01T00:00:00Z',
      timeMax: '2026-05-02T00:00:00Z',
      maxResults: 10,
      orderBy: 'startTime',
    }),
  ),
  createTimed: await capture(() =>
    google.createEvent(gCreds, 'primary', {
      summary: 'Design Sync',
      description: 'Review wireframes',
      location: 'Room A',
      start: '2026-05-01T14:00:00Z',
      end: '2026-05-01T15:00:00Z',
      timeZone: 'America/New_York',
      attendees: [{ email: 'bob@example.com', displayName: 'Bob', optional: true }],
      status: 'confirmed',
    }),
  ),
  createAllDay: await capture(() =>
    google.createEvent(gCreds, 'primary', {
      summary: 'Offsite',
      start: '2026-05-03',
      end: '2026-05-04',
      allDay: true,
    }),
  ),
  updateEvent: await capture(() =>
    google.updateEvent(gCreds, 'primary', 'evt/1', {
      summary: 'Design Sync Updated',
    }),
  ),
  deleteEvent: await capture(() => google.deleteEvent(gCreds, 'primary', 'evt/1')),
  findFreeSlots: await capture(() =>
    google.findFreeSlots(gCreds, ['primary', 'team@example.com'], {
      timeMin: '2026-05-01T09:00:00Z',
      timeMax: '2026-05-01T17:00:00Z',
      durationMinutes: 60,
      timeZone: 'UTC',
    }),
  ),
  proactiveRefresh: await capture(() =>
    google.listCalendars({ accessToken: 'stale-g', refreshToken: 'g-refresh-ok', expiresAt: 1000 }),
  ),
  reactive401Refresh: await capture(() =>
    google.listCalendars({ accessToken: 'expired-g-401', refreshToken: 'g-refresh-no-exp' }),
  ),
  error403: await capture(() =>
    google.listCalendars({ accessToken: 'forbid-g-403', refreshToken: 'g-refresh-1' }),
  ),
  errorMissingClientOn401: await capture(() =>
    googleNoClient.listCalendars({ accessToken: 'expired-g-401', refreshToken: 'g-refresh-ok' }),
  ),
  errorRefreshFailOn401: await capture(() =>
    google.listCalendars({ accessToken: 'expired-g-401', refreshToken: 'g-refresh-fail' }),
  ),
  errorEmptyTokenProactive: await capture(() =>
    google.listCalendars({
      accessToken: 'stale',
      refreshToken: 'g-refresh-empty',
      expiresAt: 1000,
    }),
  ),
  computeFreeSlotsCases: [
    googleCal.computeFreeSlots(
      [
        { start: '2026-05-01T10:00:00Z', end: '2026-05-01T11:30:00Z' },
        { start: '2026-05-01T11:00:00Z', end: '2026-05-01T12:00:00Z' },
        { start: '2026-05-01T08:00:00Z', end: '2026-05-01T09:15:00Z' },
      ],
      '2026-05-01T09:00:00Z',
      '2026-05-01T14:00:00Z',
      45,
    ),
    googleCal.computeFreeSlots([], '2026-05-01T14:00:00Z', '2026-05-01T09:00:00Z', 30),
    googleCal.computeFreeSlots([], '2026-05-01T09:00:00Z', '2026-05-01T14:00:00Z', 0),
  ],
  secrets: googleCal.calendarGoogleSecretDefinitions,
}

// ---------- 2. Microsoft Calendar ----------
const ms = msCal.createProvider({
  clientId: 'ms-client-id',
  clientSecret: 'ms-client-secret',
  apiBaseUrl: `${baseUrl}/ms`,
  tokenUrl: `${baseUrl}/ms-token`,
})
const msNoSecret = msCal.createProvider({
  clientId: 'ms-client-id',
  clientSecret: '',
  apiBaseUrl: `${baseUrl}/ms`,
  tokenUrl: `${baseUrl}/ms-token`,
})

const msCreds = { accessToken: 'valid-ms-token', refreshToken: 'ms-refresh-1' }

const microsoftResult = {
  listCalendars: await capture(() => ms.listCalendars(msCreds)),
  listEventsDefault: await capture(() =>
    ms.listEvents(msCreds, 'cal-1', {
      timeMin: '2026-05-01T00:00:00Z',
      timeMax: '2026-05-02T00:00:00Z',
      maxResults: 25,
    }),
  ),
  listEventsUpdated: await capture(() =>
    ms.listEvents(msCreds, 'cal-1', {
      timeMin: '2026-05-01T00:00:00Z',
      timeMax: '2026-05-02T00:00:00Z',
      orderBy: 'updated',
    }),
  ),
  createTimed: await capture(() =>
    ms.createEvent(msCreds, 'cal-1', {
      summary: 'Sprint Plan',
      description: 'Backlog triage',
      location: 'Teams',
      start: '2026-05-01T10:00:00',
      end: '2026-05-01T11:00:00',
      timeZone: 'America/Chicago',
      attendees: [
        { email: 'carol@example.com', displayName: 'Carol', optional: false },
        { email: 'dave@example.com', optional: true },
      ],
      status: 'confirmed',
    }),
  ),
  createAllDay: await capture(() =>
    ms.createEvent(msCreds, 'cal-1', {
      summary: 'Company Holiday',
      start: '2026-05-05',
      end: '2026-05-06',
      allDay: true,
    }),
  ),
  updateEvent: await capture(() =>
    ms.updateEvent(msCreds, 'cal-1', 'ms-evt-1', {
      summary: 'Sprint Plan v2',
    }),
  ),
  deleteEvent: await capture(() => ms.deleteEvent(msCreds, 'cal-1', 'ms-evt-1')),
  findFreeSlots: await capture(() =>
    ms.findFreeSlots(msCreds, ['alice@contoso.com', 'bob@contoso.com'], {
      timeMin: '2026-05-01T09:00:00Z',
      timeMax: '2026-05-01T17:00:00Z',
      durationMinutes: 60,
      timeZone: 'UTC',
    }),
  ),
  proactiveRefreshRotated: await capture(() =>
    ms.listCalendars({
      accessToken: 'stale-ms',
      refreshToken: 'ms-refresh-rotate',
      expiresAt: 1000,
    }),
  ),
  reactive401RefreshKeepRt: await capture(() =>
    ms.listCalendars({ accessToken: 'expired-ms-401', refreshToken: 'ms-refresh-keep' }),
  ),
  error500: await capture(() =>
    ms.listCalendars({ accessToken: 'err-ms-500', refreshToken: 'ms-refresh-1' }),
  ),
  errorMissingSecretOn401: await capture(() =>
    msNoSecret.listCalendars({ accessToken: 'expired-ms-401', refreshToken: 'ms-refresh-keep' }),
  ),
  errorEmptyTokenProactive: await capture(() =>
    ms.listCalendars({ accessToken: 'stale', refreshToken: 'ms-refresh-empty', expiresAt: 1000 }),
  ),
  secrets: msCal.calendarMicrosoftSecretDefinitions,
}

console.log(JSON.stringify({ google: googleResult, microsoft: microsoftResult }))
