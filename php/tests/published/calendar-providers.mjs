import { bond, reset } from '@molecule/api-bond'
import {
  createEvent,
  deleteEvent,
  findFreeSlots,
  listCalendars,
  listEvents,
  setProvider,
  updateEvent,
} from '@molecule/api-calendar'
import {
  calendarGoogleSecretDefinitions,
  computeFreeSlots as googleComputeFreeSlots,
  createProvider as createGoogleProvider,
} from '@molecule/api-calendar-google'
import {
  calendarMicrosoftSecretDefinitions,
  computeFreeSlots as microsoftComputeFreeSlots,
  createProvider as createMicrosoftProvider,
} from '@molecule/api-calendar-microsoft'

const FIXED_NOW = 1_777_000_000_000
const origDateNow = Date.now
Date.now = () => FIXED_NOW

// Silence console logger output so stdout stays pure JSON.
bond('logger', {
  trace() {},
  debug() {},
  info() {},
  warn() {},
  error() {},
})

const normalizeHeaders = (headers = {}) => {
  const out = {}
  for (const [k, v] of Object.entries(headers)) {
    out[k.toLowerCase()] = String(v)
  }
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => a.localeCompare(b)))
}

const stripUndef = (value) => JSON.parse(JSON.stringify(value))

const runWithMocks = async (responses, fn) => {
  const queue = [...responses]
  const requests = []
  const origFetch = globalThis.fetch
  globalThis.fetch = async (url, opts = {}) => {
    requests.push({
      url: String(url),
      method: (opts.method ?? 'GET').toUpperCase(),
      headers: normalizeHeaders(opts.headers ?? {}),
      body: opts.body === undefined ? null : String(opts.body),
    })
    const next = queue.shift()
    if (!next) {
      throw new Error(`No mock response queued for ${opts.method ?? 'GET'} ${url}`)
    }
    if (next.networkError) {
      throw new TypeError(next.networkError)
    }
    const status = next.status ?? 200
    const headers = next.headers ?? {}
    if (status === 204 || next.body === null || next.body === undefined) {
      return new Response(null, { status, headers })
    }
    const rawBody = typeof next.body === 'string' ? next.body : JSON.stringify(next.body)
    return new Response(rawBody, { status, headers })
  }
  try {
    const raw = await fn()
    const normalized = stripUndef({
      ...raw,
      data: raw.data === undefined ? null : raw.data,
    })
    return { ok: true, result: normalized, requests }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err), requests }
  } finally {
    globalThis.fetch = origFetch
  }
}

const freeSlotFixtures = () => ({
  emptyBusy: [[], '2026-05-02T09:00:00Z', '2026-05-02T10:00:00Z', 30],
  tooShortWindow: [[], '2026-05-02T09:00:00Z', '2026-05-02T09:15:00Z', 30],
  overlappingUnsorted: [
    [
      { start: '2026-05-02T10:30:00Z', end: '2026-05-02T11:30:00Z' },
      { start: '2026-05-02T10:00:00Z', end: '2026-05-02T11:00:00Z' },
      { start: '2026-05-02T11:30:00Z', end: '2026-05-02T12:00:00Z' },
    ],
    '2026-05-02T09:00:00Z',
    '2026-05-02T13:00:00Z',
    30,
  ],
  shortMiddleGapDropped: [
    [
      { start: '2026-05-02T09:30:00Z', end: '2026-05-02T10:00:00Z' },
      { start: '2026-05-02T10:15:00Z', end: '2026-05-02T11:00:00Z' },
    ],
    '2026-05-02T09:00:00Z',
    '2026-05-02T11:30:00Z',
    30,
  ],
  shortEndGapsDropped: [
    [{ start: '2026-05-02T09:10:00Z', end: '2026-05-02T10:50:00Z' }],
    '2026-05-02T09:00:00Z',
    '2026-05-02T11:00:00Z',
    30,
  ],
  clampedAndOutside: [
    [
      { start: '2026-05-02T08:00:00Z', end: '2026-05-02T09:30:00Z' },
      { start: '2026-05-02T10:30:00Z', end: '2026-05-02T12:00:00Z' },
      { start: '2026-05-02T06:00:00Z', end: '2026-05-02T07:00:00Z' },
      { start: '2026-05-02T13:00:00Z', end: '2026-05-02T14:00:00Z' },
    ],
    '2026-05-02T09:00:00Z',
    '2026-05-02T11:00:00Z',
    30,
  ],
  invalidAndInverted: [
    [
      { start: 'invalid', end: '2026-05-02T10:00:00Z' },
      { start: '2026-05-02T11:00:00Z', end: '2026-05-02T10:00:00Z' },
      { start: '2026-05-02T09:30:00.0000000Z', end: '2026-05-02T10:00:00.0000000Z' },
    ],
    '2026-05-02T09:00:00-00:00',
    '2026-05-02T10:30:00+00:00',
    30,
  ],
  invalidWindowStrings: [[], 'a', 'b', 30],
  zeroDuration: [[], '2026-05-02T09:00:00Z', '2026-05-02T10:00:00Z', 0],
  negativeDuration: [[], '2026-05-02T09:00:00Z', '2026-05-02T10:00:00Z', -15],
  invertedWindow: [[], '2026-05-02T11:00:00Z', '2026-05-02T10:00:00Z', 30],
})

const evalFreeSlots = (fn) => {
  const results = {}
  for (const [name, args] of Object.entries(freeSlotFixtures())) {
    results[name] = fn(...args)
  }
  return results
}

const creds = { accessToken: 'access-1', refreshToken: 'refresh-1' }

// =========================================================================
// Google Calendar (@molecule/api-calendar-google)
// =========================================================================
const googleCases = {}
{
  const provider = createGoogleProvider({ clientId: 'g-client-id', clientSecret: 'g-client-secret' })
  setProvider(provider)

  googleCases.listCalendars = await runWithMocks(
    [
      {
        body: {
          items: [
            {
              id: 'primary',
              summary: 'Me',
              description: 'Personal',
              timeZone: 'America/Los_Angeles',
              primary: true,
              accessRole: 'owner',
            },
            { id: 'work@example.com', summary: 'Work' },
          ],
        },
      },
    ],
    () => listCalendars(creds),
  )

  googleCases.listCalendarsEmpty = await runWithMocks([{ body: {} }], () => listCalendars(creds))

  googleCases.listEvents = await runWithMocks(
    [
      {
        body: {
          items: [
            {
              id: 'evt-1',
              summary: 'Lunch',
              description: 'tasty',
              location: 'Diner',
              start: { dateTime: '2026-05-02T12:00:00Z', timeZone: 'UTC' },
              end: { dateTime: '2026-05-02T13:00:00Z', timeZone: 'UTC' },
              status: 'confirmed',
              hangoutLink: 'https://meet.google.com/abc',
              attendees: [
                { email: 'a@example.com', displayName: 'A', responseStatus: 'accepted' },
                { email: 'b@example.com', optional: true, responseStatus: 'tentative' },
                { email: '', displayName: 'noemail' },
              ],
            },
            {
              id: 'evt-2',
              summary: 'Holiday',
              start: { date: '2026-05-04' },
              end: { date: '2026-05-05' },
              attendees: [],
            },
            {
              id: 'evt-3',
              start: { dateTime: '2026-05-06T08:00:00-07:00' },
              end: { dateTime: '2026-05-06T09:00:00-07:00', timeZone: 'America/Los_Angeles' },
            },
          ],
        },
      },
    ],
    () =>
      listEvents(creds, 'work+team@example.com', {
        timeMin: '2026-05-01T00:00:00Z',
        timeMax: '2026-05-08T00:00:00Z',
        maxResults: 50,
      }),
  )

  googleCases.listEventsDefaultsAndOverrides = await runWithMocks(
    [{ body: { items: [] } }],
    () =>
      listEvents(creds, 'primary', {
        timeMin: '2026-05-01T00:00:00Z',
        timeMax: '2026-05-08T00:00:00Z',
        singleEvents: false,
        orderBy: 'updated',
      }),
  )

  googleCases.createEventTimed = await runWithMocks(
    [
      {
        body: {
          id: 'evt-new',
          summary: 'Meeting',
          description: 'Discuss Q2',
          location: 'Room 4',
          start: { dateTime: '2026-05-02T10:00:00Z', timeZone: 'UTC' },
          end: { dateTime: '2026-05-02T11:00:00Z', timeZone: 'UTC' },
          status: 'confirmed',
          attendees: [{ email: 'a@example.com', displayName: 'A', optional: false }],
        },
      },
    ],
    () =>
      createEvent(creds, 'primary', {
        summary: 'Meeting',
        description: 'Discuss Q2',
        location: 'Room 4',
        start: '2026-05-02T10:00:00Z',
        end: '2026-05-02T11:00:00Z',
        timeZone: 'UTC',
        status: 'confirmed',
        attendees: [{ email: 'a@example.com', displayName: 'A', optional: false }],
      }),
  )

  googleCases.createEventAllDay = await runWithMocks(
    [
      {
        body: {
          id: 'evt-allday',
          summary: 'Holiday',
          start: { date: '2026-05-04' },
          end: { date: '2026-05-05' },
        },
      },
    ],
    () =>
      createEvent(creds, 'primary', {
        summary: 'Holiday',
        start: '2026-05-04',
        end: '2026-05-05',
        allDay: true,
      }),
  )

  googleCases.createEventNoTz = await runWithMocks(
    [
      {
        body: {
          id: 'evt-notz',
          summary: 'Quick sync',
          start: { dateTime: '2026-05-02T10:00:00Z' },
          end: { dateTime: '2026-05-02T10:30:00Z' },
        },
      },
    ],
    () =>
      createEvent(creds, 'primary', {
        summary: 'Quick sync',
        start: '2026-05-02T10:00:00Z',
        end: '2026-05-02T10:30:00Z',
      }),
  )

  googleCases.updateEvent = await runWithMocks(
    [
      {
        body: {
          id: "evt/1+2!(a)'*",
          summary: 'New title',
          start: { dateTime: '2026-05-02T12:00:00Z' },
          end: { dateTime: '2026-05-02T13:00:00Z' },
        },
      },
    ],
    () => updateEvent(creds, 'work@example.com', "evt/1+2!(a)'*", { summary: 'New title' }),
  )

  googleCases.updateEventEmpty = await runWithMocks(
    [
      {
        body: {
          id: 'evt-1',
          summary: 'Unchanged',
          start: { dateTime: '2026-05-02T12:00:00Z' },
          end: { dateTime: '2026-05-02T13:00:00Z' },
        },
      },
    ],
    () => updateEvent(creds, 'primary', 'evt-1', {}),
  )

  googleCases.deleteEvent = await runWithMocks([{ status: 204, body: null }], () =>
    deleteEvent(creds, 'work@example.com', 'evt/1+2'),
  )

  googleCases.findFreeSlots = await runWithMocks(
    [
      {
        body: {
          calendars: {
            primary: {
              busy: [{ start: '2026-05-02T10:00:00Z', end: '2026-05-02T11:00:00Z' }],
            },
            'work@example.com': {
              busy: [{ start: '2026-05-02T12:00:00Z', end: '2026-05-02T13:00:00Z' }],
            },
          },
        },
      },
    ],
    () =>
      findFreeSlots(creds, ['primary', 'work@example.com'], {
        timeMin: '2026-05-02T09:00:00Z',
        timeMax: '2026-05-02T14:00:00Z',
        durationMinutes: 30,
      }),
  )

  googleCases.findFreeSlotsWithTimeZoneAndInvalidWindow = await runWithMocks(
    [{ body: { calendars: {} } }],
    () =>
      findFreeSlots(creds, ['primary'], {
        timeMin: 'a',
        timeMax: 'b',
        durationMinutes: 30,
        timeZone: 'America/New_York',
      }),
  )

  googleCases.reactiveRefresh401 = await runWithMocks(
    [
      { status: 401, body: { error: 'invalid_grant' } },
      { status: 200, body: { access_token: 'access-2', expires_in: 3600, token_type: 'Bearer' } },
      { status: 200, body: { items: [{ id: 'primary', summary: 'Me' }] } },
    ],
    () => listCalendars(creds),
  )

  googleCases.proactiveRefreshPast = await runWithMocks(
    [
      { status: 200, body: { access_token: 'access-fresh', expires_in: 3600 } },
      { status: 200, body: { items: [] } },
    ],
    () => listCalendars({ ...creds, expiresAt: FIXED_NOW - 1000 }),
  )

  googleCases.proactiveRefreshExactBoundary = await runWithMocks(
    [
      { status: 200, body: { access_token: 'access-boundary' } },
      { status: 200, body: { items: [] } },
    ],
    () => listCalendars({ ...creds, expiresAt: FIXED_NOW }),
  )

  googleCases.futureExpiresNoRefresh = await runWithMocks(
    [{ status: 200, body: { items: [] } }],
    () => listCalendars({ ...creds, expiresAt: FIXED_NOW + 60_000 }),
  )

  googleCases.non401ServerError = await runWithMocks(
    [{ status: 500, body: { error_description: 'Bearer access-1 leaked' } }],
    () => listCalendars(creds),
  )

  googleCases.reactiveRefreshHttpFailure = await runWithMocks(
    [
      { status: 401, body: { error: 'expired' } },
      { status: 400, body: { error_description: 'refresh-1 revoked' } },
    ],
    () => listCalendars(creds),
  )

  googleCases.proactiveRefreshHttpFailure = await runWithMocks(
    [{ status: 400, body: { error_description: 'refresh-1 revoked' } }],
    () => listCalendars({ ...creds, expiresAt: FIXED_NOW - 1 }),
  )

  googleCases.proactiveRefreshEmptyToken = await runWithMocks(
    [{ status: 200, body: { token_type: 'Bearer' } }],
    () => listCalendars({ ...creds, expiresAt: FIXED_NOW - 1 }),
  )

  googleCases.proactiveRefreshNonJson = await runWithMocks(
    [{ status: 200, body: 'not-json' }],
    () => listCalendars({ ...creds, expiresAt: FIXED_NOW - 1 }),
  )

  googleCases.deleteEventWith401Refresh = await runWithMocks(
    [
      { status: 401, body: { error: 'expired' } },
      { status: 200, body: { access_token: 'access-del', expires_in: 1200 } },
      { status: 204, body: null },
    ],
    () => deleteEvent(creds, 'primary', 'evt-del'),
  )

  googleCases.noDoubleRefreshOnSecond401 = await runWithMocks(
    [
      { status: 401, body: { error: 'expired' } },
      { status: 200, body: { access_token: 'access-2', expires_in: 3600 } },
      { status: 401, body: { error: 'still_unauthorized' } },
    ],
    () => listCalendars(creds),
  )

  googleCases.proactiveRefreshThen401NoSecondRefresh = await runWithMocks(
    [
      { status: 200, body: { access_token: 'access-2', expires_in: 3600 } },
      { status: 401, body: { error: 'rejected' } },
    ],
    () => listCalendars({ ...creds, expiresAt: FIXED_NOW - 1 }),
  )

  googleCases.networkError = await runWithMocks(
    [{ networkError: 'socket hang up access-1' }],
    () => listCalendars(creds),
  )

  const prevGId = process.env.OAUTH_GOOGLE_CLIENT_ID
  const prevGSec = process.env.OAUTH_GOOGLE_CLIENT_SECRET
  delete process.env.OAUTH_GOOGLE_CLIENT_ID
  delete process.env.OAUTH_GOOGLE_CLIENT_SECRET

  const noCredsGoogle = createGoogleProvider()
  setProvider(noCredsGoogle)
  googleCases.missingClientIdOn401 = await runWithMocks(
    [{ status: 401, body: {} }],
    () => listCalendars(creds),
  )

  const onlyIdGoogle = createGoogleProvider({ clientId: 'only-id' })
  setProvider(onlyIdGoogle)
  googleCases.missingClientSecretOnProactive = await runWithMocks([], () =>
    listCalendars({ ...creds, expiresAt: FIXED_NOW - 1 }),
  )

  const customGoogle = createGoogleProvider({
    clientId: 'custom-id',
    clientSecret: 'custom-secret',
    apiBaseUrl: 'https://fake-google.test/calendar/v3',
    tokenUrl: 'https://fake-google.test/token',
    timeoutMs: 1234,
  })
  setProvider(customGoogle)
  googleCases.customUrls = await runWithMocks(
    [
      { status: 200, body: { access_token: 'custom-access', expires_in: 1800 } },
      { status: 200, body: { items: [] } },
    ],
    () => listCalendars({ ...creds, expiresAt: FIXED_NOW - 1 }),
  )

  if (prevGId !== undefined) process.env.OAUTH_GOOGLE_CLIENT_ID = prevGId
  if (prevGSec !== undefined) process.env.OAUTH_GOOGLE_CLIENT_SECRET = prevGSec
}

// =========================================================================
// Microsoft Calendar (@molecule/api-calendar-microsoft)
// =========================================================================
const microsoftCases = {}
{
  const provider = createMicrosoftProvider({ clientId: 'm-client-id', clientSecret: 'm-client-secret' })
  setProvider(provider)

  microsoftCases.listCalendars = await runWithMocks(
    [
      {
        body: {
          value: [
            { id: 'cal-1', name: 'Calendar', isDefaultCalendar: true, canEdit: true },
            { id: 'cal-2', name: 'Shared', description: 'Team', canEdit: false },
            { id: 'cal-3' },
          ],
        },
      },
    ],
    () => listCalendars(creds),
  )

  microsoftCases.listCalendarsEmpty = await runWithMocks([{ body: {} }], () => listCalendars(creds))

  microsoftCases.listEvents = await runWithMocks(
    [
      {
        body: {
          value: [
            {
              id: 'evt-1',
              subject: 'Lunch',
              bodyPreview: 'tasty',
              location: { displayName: 'Diner' },
              start: { dateTime: '2026-05-02T12:00:00.0000000', timeZone: 'UTC' },
              end: { dateTime: '2026-05-02T13:00:00.0000000', timeZone: 'UTC' },
              showAs: 'busy',
              isAllDay: false,
              onlineMeeting: { joinUrl: 'https://teams.microsoft.com/abc' },
              attendees: [
                {
                  type: 'required',
                  emailAddress: { address: 'a@example.com', name: 'A' },
                  status: { response: 'accepted' },
                },
                {
                  type: 'optional',
                  emailAddress: { address: 'b@example.com', name: 'B' },
                  status: { response: 'tentative' },
                },
                {
                  type: 'required',
                  emailAddress: { name: 'no-email' },
                },
              ],
            },
            {
              id: 'evt-2',
              subject: 'Holiday',
              isAllDay: true,
              showAs: 'oof',
              start: { dateTime: '2026-05-04T00:00:00.0000000', timeZone: 'UTC' },
              end: { dateTime: '2026-05-05T00:00:00.0000000', timeZone: 'UTC' },
              attendees: [{ type: 'required', emailAddress: { name: 'only-missing' } }],
            },
            {
              id: 'evt-3',
              subject: 'Local Event',
              body: { contentType: 'text', content: 'Full body' },
              bodyPreview: 'Preview ignored',
              showAs: 'workingElsewhere',
              onlineMeetingUrl: 'https://teams.microsoft.com/legacy',
              start: { dateTime: '2026-05-06T09:00:00', timeZone: 'America/New_York' },
              end: { dateTime: '2026-05-06T10:00:00+00:00', timeZone: 'UTC' },
            },
            {
              id: 'evt-4',
              body: { contentType: 'text', content: '' },
              bodyPreview: 'Preview must not override empty body.content',
              showAs: 'free',
              start: { dateTime: '2026-05-07T09:00:00Z', timeZone: 'UTC' },
              end: { dateTime: '2026-05-07T10:00:00Z', timeZone: 'UTC' },
            },
            {
              id: 'evt-5',
              showAs: 'unknown',
              start: {},
              end: { dateTime: '2026-05-07T11:00:00', timeZone: 'Europe/London' },
            },
          ],
        },
      },
    ],
    () =>
      listEvents(creds, 'cal/1+a', {
        timeMin: '2026-05-01T00:00:00Z',
        timeMax: '2026-05-08T00:00:00Z',
        maxResults: 50,
      }),
  )

  microsoftCases.listEventsOrderUpdatedNoTop = await runWithMocks(
    [{ body: { value: [] } }],
    () =>
      listEvents(creds, 'cal-1', {
        timeMin: '2026-05-01T00:00:00Z',
        timeMax: '2026-05-08T00:00:00Z',
        orderBy: 'updated',
      }),
  )

  microsoftCases.createEventTimed = await runWithMocks(
    [
      {
        body: {
          id: 'evt-new',
          subject: 'Meeting',
          body: { contentType: 'text', content: 'Agenda' },
          location: { displayName: 'Room 1' },
          start: { dateTime: '2026-05-02T10:00:00.0000000', timeZone: 'UTC' },
          end: { dateTime: '2026-05-02T11:00:00.0000000', timeZone: 'UTC' },
        },
      },
    ],
    () =>
      createEvent(creds, 'cal-1', {
        summary: 'Meeting',
        description: 'Agenda',
        location: 'Room 1',
        start: '2026-05-02T10:00:00Z',
        end: '2026-05-02T11:00:00Z',
        timeZone: 'America/New_York',
        status: 'confirmed',
        attendees: [
          { email: 'r@example.com', displayName: 'Req' },
          { email: 'o@example.com', optional: true },
        ],
      }),
  )

  microsoftCases.createEventAllDay = await runWithMocks(
    [
      {
        body: {
          id: 'evt-allday',
          subject: 'Holiday',
          isAllDay: true,
          start: { dateTime: '2026-05-04T00:00:00.0000000', timeZone: 'UTC' },
          end: { dateTime: '2026-05-05T00:00:00.0000000', timeZone: 'UTC' },
        },
      },
    ],
    () =>
      createEvent(creds, 'cal-1', {
        summary: 'Holiday',
        start: '2026-05-04',
        end: '2026-05-05',
        timeZone: 'America/Los_Angeles',
        allDay: true,
      }),
  )

  microsoftCases.createEventDefaultUtc = await runWithMocks(
    [
      {
        body: {
          id: 'evt-utc',
          subject: 'Sync',
          start: { dateTime: '2026-05-02T10:00:00.0000000', timeZone: 'UTC' },
          end: { dateTime: '2026-05-02T11:00:00.0000000', timeZone: 'UTC' },
        },
      },
    ],
    () =>
      createEvent(creds, 'cal-1', {
        summary: 'Sync',
        start: '2026-05-02T10:00:00Z',
        end: '2026-05-02T11:00:00Z',
      }),
  )

  microsoftCases.updateEvent = await runWithMocks(
    [
      {
        body: {
          id: "evt/1+2!(a)'*",
          subject: 'New title',
          start: { dateTime: '2026-05-02T12:00:00.0000000', timeZone: 'UTC' },
          end: { dateTime: '2026-05-02T13:00:00.0000000', timeZone: 'UTC' },
        },
      },
    ],
    () => updateEvent(creds, 'cal-1', "evt/1+2!(a)'*", { summary: 'New title' }),
  )

  microsoftCases.updateEventEmpty = await runWithMocks(
    [
      {
        body: {
          id: 'evt-1',
          subject: 'Same',
          start: { dateTime: '2026-05-02T12:00:00.0000000', timeZone: 'UTC' },
          end: { dateTime: '2026-05-02T13:00:00.0000000', timeZone: 'UTC' },
        },
      },
    ],
    () => updateEvent(creds, 'cal-1', 'evt-1', {}),
  )

  microsoftCases.deleteEvent = await runWithMocks([{ status: 204, body: null }], () =>
    deleteEvent(creds, 'cal-1', 'evt/1+2'),
  )

  microsoftCases.findFreeSlots = await runWithMocks(
    [
      {
        body: {
          value: [
            {
              scheduleId: 'a@example.com',
              scheduleItems: [
                {
                  status: 'busy',
                  start: { dateTime: '2026-05-02T10:00:00.0000000', timeZone: 'UTC' },
                  end: { dateTime: '2026-05-02T11:00:00.0000000', timeZone: 'UTC' },
                },
                {
                  status: 'free',
                  start: { dateTime: '2026-05-02T11:00:00.0000000', timeZone: 'UTC' },
                  end: { dateTime: '2026-05-02T11:30:00.0000000', timeZone: 'UTC' },
                },
                {
                  status: 'busy',
                  start: {},
                  end: { dateTime: '2026-05-02T11:45:00.0000000', timeZone: 'UTC' },
                },
              ],
            },
            {
              // Positional fallback (no scheduleId)
              scheduleItems: [
                {
                  status: 'tentative',
                  start: { dateTime: '2026-05-02T12:00:00.0000000', timeZone: 'UTC' },
                  end: { dateTime: '2026-05-02T13:00:00.0000000', timeZone: 'UTC' },
                },
              ],
            },
          ],
        },
      },
    ],
    () =>
      findFreeSlots(creds, ['a@example.com', 'b@example.com'], {
        timeMin: '2026-05-02T09:00:00Z',
        timeMax: '2026-05-02T14:00:00Z',
        durationMinutes: 30,
      }),
  )

  microsoftCases.findFreeSlotsCustomTimeZone = await runWithMocks(
    [{ body: { value: [] } }],
    () =>
      findFreeSlots(creds, ['a@example.com'], {
        timeMin: 'a',
        timeMax: 'b',
        durationMinutes: 30,
        timeZone: 'America/New_York',
      }),
  )

  microsoftCases.reactiveRefresh401RotatedRefreshToken = await runWithMocks(
    [
      { status: 401, body: { error: 'invalid_grant' } },
      {
        status: 200,
        body: {
          access_token: 'access-2',
          refresh_token: 'refresh-2',
          expires_in: 3600,
          token_type: 'Bearer',
        },
      },
      { status: 200, body: { value: [{ id: 'cal-1', name: 'Default' }] } },
    ],
    () => listCalendars(creds),
  )

  microsoftCases.reactiveRefresh401KeepsRefreshToken = await runWithMocks(
    [
      { status: 401, body: {} },
      { status: 200, body: { access_token: 'access-2', expires_in: 3600 } },
      { status: 200, body: { value: [] } },
    ],
    () => listCalendars(creds),
  )

  microsoftCases.proactiveRefreshPast = await runWithMocks(
    [
      { status: 200, body: { access_token: 'access-fresh', expires_in: 3600 } },
      { status: 200, body: { value: [] } },
    ],
    () => listCalendars({ ...creds, expiresAt: FIXED_NOW - 1000 }),
  )

  microsoftCases.proactiveRefreshExactBoundaryNoExpiresIn = await runWithMocks(
    [
      { status: 200, body: { access_token: 'access-boundary' } },
      { status: 200, body: { value: [] } },
    ],
    () => listCalendars({ ...creds, expiresAt: FIXED_NOW }),
  )

  microsoftCases.futureExpiresNoRefresh = await runWithMocks(
    [{ status: 200, body: { value: [] } }],
    () => listCalendars({ ...creds, expiresAt: FIXED_NOW + 60_000 }),
  )

  microsoftCases.non401ServerError = await runWithMocks(
    [{ status: 500, body: { error_description: 'Bearer access-1 leaked' } }],
    () => listCalendars(creds),
  )

  microsoftCases.reactiveRefreshHttpFailure = await runWithMocks(
    [
      { status: 401, body: { error: 'expired' } },
      { status: 400, body: { error_description: 'refresh-1 revoked' } },
    ],
    () => listCalendars(creds),
  )

  microsoftCases.proactiveRefreshHttpFailure = await runWithMocks(
    [{ status: 400, body: { error_description: 'refresh-1 revoked' } }],
    () => listCalendars({ ...creds, expiresAt: FIXED_NOW - 1 }),
  )

  microsoftCases.proactiveRefreshEmptyToken = await runWithMocks(
    [{ status: 200, body: { token_type: 'Bearer' } }],
    () => listCalendars({ ...creds, expiresAt: FIXED_NOW - 1 }),
  )

  microsoftCases.proactiveRefreshNonJson = await runWithMocks(
    [{ status: 200, body: 'not-json' }],
    () => listCalendars({ ...creds, expiresAt: FIXED_NOW - 1 }),
  )

  microsoftCases.deleteEventWith401Refresh = await runWithMocks(
    [
      { status: 401, body: { error: 'expired' } },
      { status: 200, body: { access_token: 'access-del', refresh_token: 'refresh-del', expires_in: 1200 } },
      { status: 204, body: null },
    ],
    () => deleteEvent(creds, 'cal-1', 'evt-del'),
  )

  microsoftCases.noDoubleRefreshOnSecond401 = await runWithMocks(
    [
      { status: 401, body: { error: 'expired' } },
      { status: 200, body: { access_token: 'access-2', expires_in: 3600 } },
      { status: 401, body: { error: 'still_unauthorized' } },
    ],
    () => listCalendars(creds),
  )

  microsoftCases.proactiveRefreshThen401NoSecondRefresh = await runWithMocks(
    [
      { status: 200, body: { access_token: 'access-2', expires_in: 3600 } },
      { status: 401, body: { error: 'rejected' } },
    ],
    () => listCalendars({ ...creds, expiresAt: FIXED_NOW - 1 }),
  )

  microsoftCases.networkError = await runWithMocks(
    [{ networkError: 'socket hang up access-1' }],
    () => listCalendars(creds),
  )

  const prevMId = process.env.OAUTH_MICROSOFT_CLIENT_ID
  const prevMSec = process.env.OAUTH_MICROSOFT_CLIENT_SECRET
  delete process.env.OAUTH_MICROSOFT_CLIENT_ID
  delete process.env.OAUTH_MICROSOFT_CLIENT_SECRET

  const noCredsMs = createMicrosoftProvider()
  setProvider(noCredsMs)
  microsoftCases.missingClientIdOn401 = await runWithMocks(
    [{ status: 401, body: {} }],
    () => listCalendars(creds),
  )

  const onlyIdMs = createMicrosoftProvider({ clientId: 'only-id' })
  setProvider(onlyIdMs)
  microsoftCases.missingClientSecretOnProactive = await runWithMocks([], () =>
    listCalendars({ ...creds, expiresAt: FIXED_NOW - 1 }),
  )

  const customMs = createMicrosoftProvider({
    clientId: 'custom-id',
    clientSecret: 'custom-secret',
    apiBaseUrl: 'https://fake-graph.test/v1',
    tokenUrl: 'https://fake-graph.test/token',
    scope: 'Calendars.ReadWrite offline_access',
    timeoutMs: 1234,
  })
  setProvider(customMs)
  microsoftCases.customUrlsAndScope = await runWithMocks(
    [
      { status: 200, body: { access_token: 'custom-access', expires_in: 1800 } },
      { status: 200, body: { value: [] } },
    ],
    () => listCalendars({ ...creds, expiresAt: FIXED_NOW - 1 }),
  )

  if (prevMId !== undefined) process.env.OAUTH_MICROSOFT_CLIENT_ID = prevMId
  if (prevMSec !== undefined) process.env.OAUTH_MICROSOFT_CLIENT_SECRET = prevMSec
}

Date.now = origDateNow
reset()

process.stdout.write(
  JSON.stringify({
    fixedNow: FIXED_NOW,
    google: {
      secrets: calendarGoogleSecretDefinitions,
      freeSlots: evalFreeSlots(googleComputeFreeSlots),
      cases: googleCases,
    },
    microsoft: {
      secrets: calendarMicrosoftSecretDefinitions,
      freeSlots: evalFreeSlots(microsoftComputeFreeSlots),
      cases: microsoftCases,
    },
  }),
)
