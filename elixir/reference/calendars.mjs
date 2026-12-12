import { bond } from '@molecule/api-bond'
import { provider as httpFetch } from '@molecule/api-http-fetch'
import { createProvider as createGoogle, computeFreeSlots } from '@molecule/api-calendar-google'
import { createProvider as createMicrosoft } from '@molecule/api-calendar-microsoft'

bond('http', httpFetch)

const calls = []
const queue = []
const realFetch = globalThis.fetch
globalThis.fetch = async (url, init = {}) => {
  calls.push({
    url: String(url),
    method: init.method ?? 'GET',
    headers: Object.fromEntries(new Headers(init.headers ?? {}).entries()),
    body: init.body ? String(init.body) : null,
  })
  const next = queue.shift()
  return new Response(typeof next.body === 'string' ? next.body : JSON.stringify(next.body), {
    status: next.status,
    headers: { 'content-type': 'application/json' },
  })
}

const slots = computeFreeSlots(
  [
    { start: '2026-05-01T09:30:00Z', end: '2026-05-01T10:30:00Z' },
    { start: '2026-05-01T10:15:00Z', end: '2026-05-01T11:00:00Z' },
    { start: '2026-05-01T11:15:00Z', end: '2026-05-01T12:00:00Z' },
  ],
  '2026-05-01T09:00:00Z',
  '2026-05-01T13:00:00Z',
  30,
)

// Google Calendar
const g = createGoogle({
  clientId: 'gid',
  clientSecret: 'gsec',
  apiBaseUrl: 'https://gcal.test',
  tokenUrl: 'https://gtok.test/token',
})
const creds = { accessToken: 'tok1', refreshToken: 'ref1', expiresAt: Date.now() + 600_000 }

queue.push({
  status: 200,
  body: {
    items: [
      { id: 'primary', summary: 'Main', timeZone: 'UTC', primary: true, accessRole: 'owner' },
    ],
  },
})
const gCals = await g.listCalendars(creds)

queue.push({ status: 401, body: {} })
queue.push({ status: 200, body: { access_token: 'tok2', expires_in: 3600 } })
queue.push({
  status: 200,
  body: {
    items: [
      {
        id: 'e1',
        summary: 'Standup',
        start: { dateTime: '2026-05-01T10:00:00Z', timeZone: 'UTC' },
        end: { dateTime: '2026-05-01T10:30:00Z', timeZone: 'UTC' },
        attendees: [
          { email: 'a@x.test', displayName: 'Ada', optional: true, responseStatus: 'accepted' },
        ],
        status: 'confirmed',
      },
    ],
  },
})
const gEvents = await g.listEvents(creds, 'primary', {
  timeMin: '2026-05-01T00:00:00Z',
  timeMax: '2026-05-02T00:00:00Z',
  maxResults: 10,
})

queue.push({
  status: 200,
  body: {
    id: 'e2',
    summary: 'Holiday',
    start: { date: '2026-05-05' },
    end: { date: '2026-05-06' },
  },
})
const gCreated = await g.createEvent(creds, 'primary', {
  summary: 'Holiday',
  start: '2026-05-05',
  end: '2026-05-06',
  allDay: true,
})

queue.push({
  status: 200,
  body: {
    calendars: {
      primary: { busy: [{ start: '2026-05-01T10:00:00Z', end: '2026-05-01T11:00:00Z' }] },
    },
  },
})
const gFree = await g.findFreeSlots(creds, ['primary'], {
  timeMin: '2026-05-01T09:00:00Z',
  timeMax: '2026-05-01T12:00:00Z',
  durationMinutes: 60,
})
const gCalls = calls.splice(0)

// Microsoft Calendar
const m = createMicrosoft({
  clientId: 'mid',
  clientSecret: 'msec',
  apiBaseUrl: 'https://mcal.test',
  tokenUrl: 'https://mtok.test/token',
})
queue.push({
  status: 200,
  body: { value: [{ id: 'cal1', name: 'Work', isDefaultCalendar: true, canEdit: true }] },
})
const mCals = await m.listCalendars(creds)

queue.push({
  status: 200,
  body: {
    value: [
      {
        id: 'me1',
        subject: 'Sync',
        body: { content: 'Notes' },
        location: { displayName: 'Room 1' },
        start: { dateTime: '2026-05-01T10:00:00', timeZone: 'UTC' },
        end: { dateTime: '2026-05-01T10:30:00', timeZone: 'UTC' },
        isAllDay: false,
        showAs: 'busy',
        attendees: [
          {
            type: 'optional',
            emailAddress: { address: 'b@x.test', name: 'Bob' },
            status: { response: 'accepted' },
          },
        ],
      },
    ],
  },
})
const mEvents = await m.listEvents(creds, 'cal1', {
  timeMin: '2026-05-01T00:00:00Z',
  timeMax: '2026-05-02T00:00:00Z',
  orderBy: 'updated',
})

queue.push({
  status: 200,
  body: {
    value: [
      {
        scheduleId: 'cal1',
        scheduleItems: [
          {
            status: 'free',
            start: { dateTime: '2026-05-01T09:00:00', timeZone: 'UTC' },
            end: { dateTime: '2026-05-01T09:30:00', timeZone: 'UTC' },
          },
          {
            status: 'busy',
            start: { dateTime: '2026-05-01T10:00:00', timeZone: 'UTC' },
            end: { dateTime: '2026-05-01T11:00:00', timeZone: 'UTC' },
          },
        ],
      },
    ],
  },
})
const mFree = await m.findFreeSlots(creds, ['cal1'], {
  timeMin: '2026-05-01T09:00:00Z',
  timeMax: '2026-05-01T12:00:00Z',
  durationMinutes: 60,
})
const mCalls = calls.splice(0)

globalThis.fetch = realFetch
console.log(
  JSON.stringify({
    slots,
    google: { cals: gCals, events: gEvents, created: gCreated, free: gFree, calls: gCalls },
    microsoft: { cals: mCals, events: mEvents, free: mFree, calls: mCalls },
  }),
)
