/**
 * Tests for the Google Meet video-meetings provider: meeting lifecycle, listing, error
 * normalization, failure telemetry and base URL resolution. No network: `fetch` is mocked.
 *
 * @module
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { trackBondFailure } from '@molecule/api-analytics'

import {
  createProvider,
  GOOGLE_MEET_CALENDAR_SCOPE,
  GOOGLE_MEET_DEFAULT_BASE_URL,
  GOOGLE_MEET_DEFAULT_TOKEN_URL,
  GoogleMeetApiError,
  GoogleMeetConferenceError,
  type GoogleMeetVideoMeetingsConfig,
  provider,
  videoMeetingsGoogleMeetSecretDefinitions,
} from '../index.js'
import {
  ACCESS_TOKEN,
  calendarError,
  jsonResponse,
  MEET_URL,
  meetEvent,
  mockFetch,
  noContent,
  NOW,
  queueToken,
  sent,
  sentForm,
  sentJson,
} from './helpers.js'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

const BASE = 'https://www.googleapis.com/calendar/v3'
const EVENTS = `${BASE}/calendars/primary/events`
const BOND = 'video-meetings-google-meet'

const makeProvider = (
  config: GoogleMeetVideoMeetingsConfig = {},
): ReturnType<typeof createProvider> => createProvider({ now: () => NOW, ...config })

describe('@molecule/api-video-meetings-google-meet provider', () => {
  const originalEnv = process.env

  beforeEach(() => {
    vi.resetAllMocks()
    vi.stubGlobal('fetch', mockFetch)
    process.env = { ...originalEnv }
    for (const key of Object.keys(process.env)) {
      if (key.startsWith('GOOGLE_MEET_')) delete process.env[key]
    }
    process.env.GOOGLE_MEET_CLIENT_ID = 'client-123.apps.googleusercontent.com'
    process.env.GOOGLE_MEET_CLIENT_SECRET = 'GOCSPX-secret'
    process.env.GOOGLE_MEET_REFRESH_TOKEN = '1//refresh-token'
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    process.env = originalEnv
  })

  describe('exports', () => {
    it('exports a typed default provider implementing every core method', () => {
      expect(typeof provider.createMeeting).toBe('function')
      expect(typeof provider.getMeeting).toBe('function')
      expect(typeof provider.updateMeeting).toBe('function')
      expect(typeof provider.deleteMeeting).toBe('function')
      expect(typeof provider.listMeetings).toBe('function')
      expect(Object.keys(provider).sort()).toEqual([
        'createMeeting',
        'deleteMeeting',
        'getMeeting',
        'listMeetings',
        'updateMeeting',
      ])
    })

    it('exports the vendor endpoints as constants', () => {
      expect(GOOGLE_MEET_DEFAULT_BASE_URL).toBe(BASE)
      expect(GOOGLE_MEET_DEFAULT_TOKEN_URL).toBe('https://oauth2.googleapis.com/token')
      expect(GOOGLE_MEET_CALENDAR_SCOPE).toBe('https://www.googleapis.com/auth/calendar.events')
    })

    it('exports secret definitions for every GOOGLE_MEET_* key, none individually required', () => {
      expect(videoMeetingsGoogleMeetSecretDefinitions.map((d) => d.key)).toEqual([
        'GOOGLE_MEET_CLIENT_ID',
        'GOOGLE_MEET_CLIENT_SECRET',
        'GOOGLE_MEET_REFRESH_TOKEN',
        'GOOGLE_MEET_SERVICE_ACCOUNT_JSON',
        'GOOGLE_MEET_IMPERSONATE_EMAIL',
        'GOOGLE_MEET_CALENDAR_ID',
      ])
      for (const definition of videoMeetingsGoogleMeetSecretDefinitions) {
        expect(definition.required).toBe(false)
        expect(definition.description).toMatch(/^[^—]+ — .+/)
        expect(definition.helpUrl).toMatch(/^https:\/\//)
        expect(definition.example).toBeTruthy()
      }
    })

    it('does not touch the network or the environment at creation', () => {
      delete process.env.GOOGLE_MEET_CLIENT_ID
      expect(() => createProvider()).not.toThrow()
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('serves calls through the exported default provider from the environment', async () => {
      queueToken()
      mockFetch.mockResolvedValueOnce(jsonResponse(200, meetEvent()))

      const meeting = await provider.getMeeting('evt123')

      expect(meeting?.joinUrl).toBe(MEET_URL)
      expect(sent(0).url).toBe(GOOGLE_MEET_DEFAULT_TOKEN_URL)
      expect(sent(1).url).toBe(`${EVENTS}/evt123`)
    })
  })

  describe('createMeeting', () => {
    it('inserts a Calendar event with a Meet conference request and maps the result', async () => {
      queueToken()
      mockFetch.mockResolvedValueOnce(
        jsonResponse(
          200,
          meetEvent({ attendees: [{ email: 'guest@example.com', responseStatus: 'needsAction' }] }),
        ),
      )

      const meeting = await makeProvider().createMeeting({
        topic: 'Quarterly review',
        agenda: 'Numbers and plans',
        startTime: new Date('2027-01-15T17:00:00Z'),
        durationMinutes: 45,
        timezone: 'America/New_York',
        settings: { extra: { attendees: [{ email: 'guest@example.com' }] } },
      })

      expect(mockFetch).toHaveBeenCalledTimes(2)
      const token = sent(0)
      expect(token.url).toBe('https://oauth2.googleapis.com/token')
      expect(token.method).toBe('POST')
      expect(token.headers.get('content-type')).toBe('application/x-www-form-urlencoded')
      expect(Object.fromEntries(sentForm(0))).toEqual({
        grant_type: 'refresh_token',
        client_id: 'client-123.apps.googleusercontent.com',
        client_secret: 'GOCSPX-secret',
        refresh_token: '1//refresh-token',
      })

      const insert = sent(1)
      expect(insert.url).toBe(`${EVENTS}?conferenceDataVersion=1`)
      expect(insert.method).toBe('POST')
      expect(insert.redirect).toBe('error')
      expect(insert.headers.get('authorization')).toBe(`Bearer ${ACCESS_TOKEN}`)
      expect(insert.headers.get('content-type')).toBe('application/json')
      expect(insert.headers.get('accept')).toBe('application/json')
      const body = sentJson(1)
      expect(body).toEqual({
        attendees: [{ email: 'guest@example.com' }],
        summary: 'Quarterly review',
        description: 'Numbers and plans',
        start: { dateTime: '2027-01-15T17:00:00.000Z', timeZone: 'America/New_York' },
        end: { dateTime: '2027-01-15T17:45:00.000Z', timeZone: 'America/New_York' },
        conferenceData: {
          createRequest: {
            requestId: expect.stringMatching(/^[0-9a-f-]{36}$/),
            conferenceSolutionKey: { type: 'hangoutsMeet' },
          },
        },
        extendedProperties: { private: { moleculeMeetingType: 'scheduled' } },
      })

      expect(meeting).toEqual({
        id: 'evt123',
        topic: 'Quarterly review',
        joinUrl: MEET_URL,
        meetingCode: 'abc-defg-hij',
        startTime: new Date('2027-01-15T17:00:00Z'),
        durationMinutes: 45,
        agenda: 'Numbers and plans',
        timezone: 'America/New_York',
        type: 'scheduled',
        settings: {
          extra: { attendees: [{ email: 'guest@example.com', responseStatus: 'needsAction' }] },
        },
      })
      expect(meeting.startUrl).toBeUndefined()
      expect(meeting.password).toBeUndefined()
    })

    it('uses a fresh conference requestId per meeting', async () => {
      queueToken()
      mockFetch.mockResolvedValueOnce(jsonResponse(200, meetEvent()))
      mockFetch.mockResolvedValueOnce(jsonResponse(200, meetEvent({ id: 'evt456' })))
      const meet = makeProvider()

      await meet.createMeeting({ topic: 'A', startTime: new Date(NOW) })
      await meet.createMeeting({ topic: 'B', startTime: new Date(NOW) })

      const first = sentJson(1).conferenceData as { createRequest: { requestId: string } }
      const second = sentJson(2).conferenceData as { createRequest: { requestId: string } }
      expect(first.createRequest.requestId).not.toBe(second.createRequest.requestId)
    })

    it('creates an instant meeting starting now for 60 minutes when no time is given', async () => {
      queueToken()
      mockFetch.mockResolvedValueOnce(
        jsonResponse(
          200,
          meetEvent({ extendedProperties: { private: { moleculeMeetingType: 'instant' } } }),
        ),
      )

      const meeting = await makeProvider().createMeeting({ topic: 'Quick sync' })

      const body = sentJson(1)
      expect(body.start).toEqual({ dateTime: '2027-01-10T12:00:00.000Z' })
      expect(body.end).toEqual({ dateTime: '2027-01-10T13:00:00.000Z' })
      expect(body.extendedProperties).toEqual({ private: { moleculeMeetingType: 'instant' } })
      expect(body).not.toHaveProperty('description')
      expect(meeting.type).toBe('instant')
    })

    it('ignores password and the Meet room flags the Calendar API cannot set', async () => {
      queueToken()
      mockFetch.mockResolvedValueOnce(jsonResponse(200, meetEvent()))

      await makeProvider().createMeeting({
        topic: 'Locked',
        startTime: new Date(NOW),
        password: 'hunter2',
        settings: {
          hostVideo: true,
          participantVideo: false,
          joinBeforeHost: true,
          muteUponEntry: true,
          waitingRoom: true,
          autoRecording: 'cloud',
        },
      })

      const body = sentJson(1)
      expect(Object.keys(body).sort()).toEqual([
        'conferenceData',
        'end',
        'extendedProperties',
        'start',
        'summary',
      ])
      expect(JSON.stringify(body)).not.toContain('hunter2')
    })

    it('lets normalized fields win over settings.extra and merges extendedProperties', async () => {
      queueToken()
      mockFetch.mockResolvedValueOnce(jsonResponse(200, meetEvent()))

      await makeProvider().createMeeting({
        topic: 'Real topic',
        startTime: new Date(NOW),
        settings: {
          extra: {
            summary: 'Overridden',
            visibility: 'private',
            extendedProperties: { private: { crmId: '42' }, shared: { team: 'sales' } },
          },
        },
      })

      const body = sentJson(1)
      expect(body.summary).toBe('Real topic')
      expect(body.visibility).toBe('private')
      expect(body.extendedProperties).toEqual({
        private: { crmId: '42', moleculeMeetingType: 'scheduled' },
        shared: { team: 'sales' },
      })
    })

    it('creates a recurring series from settings.extra.recurrence, defaulting the zone to UTC', async () => {
      queueToken()
      mockFetch.mockResolvedValueOnce(
        jsonResponse(
          200,
          meetEvent({
            recurrence: ['RRULE:FREQ=WEEKLY;COUNT=10'],
            extendedProperties: { private: { moleculeMeetingType: 'recurring' } },
          }),
        ),
      )

      const meeting = await makeProvider().createMeeting({
        topic: 'Standup',
        type: 'recurring',
        startTime: new Date('2027-01-18T14:00:00Z'),
        durationMinutes: 15,
        settings: { extra: { recurrence: ['RRULE:FREQ=WEEKLY;COUNT=10'] } },
      })

      const body = sentJson(1)
      expect(body.recurrence).toEqual(['RRULE:FREQ=WEEKLY;COUNT=10'])
      expect(body.start).toEqual({ dateTime: '2027-01-18T14:00:00.000Z', timeZone: 'UTC' })
      expect(body.end).toEqual({ dateTime: '2027-01-18T14:15:00.000Z', timeZone: 'UTC' })
      expect(body.extendedProperties).toEqual({ private: { moleculeMeetingType: 'recurring' } })
      expect(meeting.type).toBe('recurring')
      expect(meeting.settings?.extra?.recurrence).toEqual(['RRULE:FREQ=WEEKLY;COUNT=10'])
    })

    it('infers a recurring meeting from a recurrence rule without an explicit type', async () => {
      queueToken()
      mockFetch.mockResolvedValueOnce(jsonResponse(200, meetEvent()))

      await makeProvider().createMeeting({
        topic: 'Series',
        startTime: new Date(NOW),
        timezone: 'Europe/Berlin',
        settings: { extra: { recurrence: ['RRULE:FREQ=DAILY;COUNT=3'] } },
      })

      expect(sentJson(1).extendedProperties).toEqual({
        private: { moleculeMeetingType: 'recurring' },
      })
      expect(sentJson(1).start).toEqual({
        dateTime: '2027-01-10T12:00:00.000Z',
        timeZone: 'Europe/Berlin',
      })
    })

    it('rejects a recurring meeting without a recurrence rule before any request', async () => {
      await expect(
        makeProvider().createMeeting({
          topic: 'Standup',
          type: 'recurring',
          startTime: new Date(NOW),
        }),
      ).rejects.toThrow(/settings\.extra\.recurrence/)
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it.each([
      ['a string', 'RRULE:FREQ=DAILY'],
      ['an empty array', []],
      ['non-string lines', [42]],
    ])('rejects settings.extra.recurrence given as %s', async (_label, recurrence) => {
      await expect(
        makeProvider().createMeeting({ topic: 'Bad', settings: { extra: { recurrence } } }),
      ).rejects.toThrow(TypeError)
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it.each([
      ['an invalid startTime', { startTime: new Date('not a date') }, /startTime/],
      ['a zero duration', { durationMinutes: 0 }, /durationMinutes/],
      ['a negative duration', { durationMinutes: -5 }, /durationMinutes/],
      ['a NaN duration', { durationMinutes: Number.NaN }, /durationMinutes/],
    ])('rejects %s before any request', async (_label, options, message) => {
      await expect(makeProvider().createMeeting({ topic: 'Bad', ...options })).rejects.toThrow(
        message,
      )
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it("treats a userId other than 'me' as a calendar id and prefixes the meeting id", async () => {
      queueToken()
      mockFetch.mockResolvedValueOnce(jsonResponse(200, meetEvent()))
      mockFetch.mockResolvedValueOnce(jsonResponse(200, meetEvent()))
      const meet = makeProvider()

      const meeting = await meet.createMeeting(
        { topic: 'Team call', startTime: new Date(NOW) },
        'team@example.com',
      )
      const fetched = await meet.getMeeting(meeting.id)

      expect(sent(1).url).toBe(
        `${BASE}/calendars/team%40example.com/events?conferenceDataVersion=1`,
      )
      expect(meeting.id).toBe('team@example.com/evt123')
      expect(sent(2).url).toBe(`${BASE}/calendars/team%40example.com/events/evt123`)
      expect(fetched?.id).toBe('team@example.com/evt123')
    })

    it('uses config.calendarId, then GOOGLE_MEET_CALENDAR_ID, as the default calendar', async () => {
      process.env.GOOGLE_MEET_CALENDAR_ID = 'env-cal@group.calendar.google.com'
      queueToken()
      mockFetch.mockResolvedValueOnce(jsonResponse(200, meetEvent()))
      queueToken()
      mockFetch.mockResolvedValueOnce(jsonResponse(200, meetEvent()))

      const fromEnv = await makeProvider().createMeeting({ topic: 'Env', startTime: new Date(NOW) })
      const fromConfig = await makeProvider({ calendarId: 'config-cal' }).createMeeting({
        topic: 'Config',
        startTime: new Date(NOW),
      })

      expect(sent(1).url).toBe(
        `${BASE}/calendars/env-cal%40group.calendar.google.com/events?conferenceDataVersion=1`,
      )
      expect(fromEnv.id).toBe('evt123')
      expect(sent(3).url).toBe(`${BASE}/calendars/config-cal/events?conferenceDataVersion=1`)
      expect(fromConfig.id).toBe('evt123')
    })

    it('sends sendUpdates when configured', async () => {
      queueToken()
      mockFetch.mockResolvedValueOnce(jsonResponse(200, meetEvent()))

      await makeProvider({ sendUpdates: 'all' }).createMeeting({
        topic: 'Invite',
        startTime: new Date(NOW),
      })

      expect(sent(1).url).toBe(`${EVENTS}?conferenceDataVersion=1&sendUpdates=all`)
    })

    it('reads the join URL from the video entry point when hangoutLink is absent', async () => {
      queueToken()
      mockFetch.mockResolvedValueOnce(jsonResponse(200, meetEvent({ hangoutLink: undefined })))

      const meeting = await makeProvider().createMeeting({ topic: 'X', startTime: new Date(NOW) })

      expect(meeting.joinUrl).toBe(MEET_URL)
    })

    it('re-reads the event once when the conference is still pending', async () => {
      const pending = meetEvent({
        hangoutLink: undefined,
        conferenceData: { createRequest: { requestId: 'r', status: { statusCode: 'pending' } } },
      })
      queueToken()
      mockFetch.mockResolvedValueOnce(jsonResponse(200, pending))
      mockFetch.mockResolvedValueOnce(jsonResponse(200, meetEvent()))

      const meeting = await makeProvider().createMeeting({ topic: 'X', startTime: new Date(NOW) })

      expect(mockFetch).toHaveBeenCalledTimes(3)
      expect(sent(2).method).toBe('GET')
      expect(sent(2).url).toBe(`${EVENTS}/evt123`)
      expect(meeting.joinUrl).toBe(MEET_URL)
      expect(trackBondFailure).not.toHaveBeenCalled()
    })

    it('deletes an event created without a Meet link, reports it, and throws', async () => {
      const linkless = meetEvent({
        hangoutLink: undefined,
        conferenceData: { createRequest: { requestId: 'r', status: { statusCode: 'failure' } } },
      })
      queueToken()
      mockFetch.mockResolvedValueOnce(jsonResponse(200, linkless))
      mockFetch.mockResolvedValueOnce(noContent())

      const error = await makeProvider()
        .createMeeting({ topic: 'X', startTime: new Date(NOW) })
        .catch((caught: unknown) => caught)

      expect(error).toBeInstanceOf(GoogleMeetConferenceError)
      expect(error).toMatchObject({ eventId: 'evt123', conferenceStatus: 'failure' })
      expect(sent(2).method).toBe('DELETE')
      expect(sent(2).url).toBe(`${EVENTS}/evt123`)
      expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
        bond: BOND,
        operation: 'createMeeting',
        error: { name: 'GoogleMeetConferenceError' },
        detail: 'failure',
      })
    })

    it('still throws the conference error when the cleanup delete fails', async () => {
      queueToken()
      mockFetch.mockResolvedValueOnce(
        jsonResponse(200, meetEvent({ hangoutLink: undefined, conferenceData: undefined })),
      )
      mockFetch.mockResolvedValueOnce(
        calendarError(500, 'backendError', 'Backend Error', 'INTERNAL'),
      )

      await expect(
        makeProvider().createMeeting({ topic: 'X', startTime: new Date(NOW) }),
      ).rejects.toBeInstanceOf(GoogleMeetConferenceError)
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: BOND,
        operation: 'createMeeting',
        error: { name: 'GoogleMeetConferenceError' },
      })
      // The failed cleanup DELETE is reported under the operation that issued it.
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: BOND,
        operation: 'createMeeting',
        error: { name: 'GoogleMeetHttp500' },
        detail: 'backendError',
      })
      expect(trackBondFailure).toHaveBeenCalledTimes(2)
    })
  })

  describe('getMeeting', () => {
    it('fetches the event and maps it', async () => {
      queueToken()
      mockFetch.mockResolvedValueOnce(jsonResponse(200, meetEvent()))

      const meeting = await makeProvider().getMeeting('evt123')

      expect(sent(1).url).toBe(`${EVENTS}/evt123`)
      expect(sent(1).method).toBe('GET')
      expect(sent(1).headers.get('authorization')).toBe(`Bearer ${ACCESS_TOKEN}`)
      expect(sent(1).headers.has('content-type')).toBe(false)
      expect(sent(1).redirect).toBe('error')
      expect(meeting).toMatchObject({
        id: 'evt123',
        topic: 'Quarterly review',
        joinUrl: MEET_URL,
        meetingCode: 'abc-defg-hij',
        durationMinutes: 45,
        type: 'scheduled',
      })
    })

    it.each([404, 410])('returns null on %i without reporting a failure', async (status) => {
      queueToken()
      mockFetch.mockResolvedValueOnce(calendarError(status, 'notFound', 'Not Found', 'NOT_FOUND'))

      await expect(makeProvider().getMeeting('gone')).resolves.toBeNull()
      expect(trackBondFailure).not.toHaveBeenCalled()
    })

    it('returns null for a cancelled event', async () => {
      queueToken()
      mockFetch.mockResolvedValueOnce(jsonResponse(200, meetEvent({ status: 'cancelled' })))

      await expect(makeProvider().getMeeting('evt123')).resolves.toBeNull()
    })

    it('returns null for an event without a Meet link', async () => {
      queueToken()
      mockFetch.mockResolvedValueOnce(
        jsonResponse(200, meetEvent({ hangoutLink: undefined, conferenceData: undefined })),
      )

      await expect(makeProvider().getMeeting('evt123')).resolves.toBeNull()
    })

    it('marks an occurrence of a recurring series as recurring', async () => {
      queueToken()
      mockFetch.mockResolvedValueOnce(
        jsonResponse(200, meetEvent({ id: 'evt123_20270118T140000Z', recurringEventId: 'evt123' })),
      )

      const meeting = await makeProvider().getMeeting('evt123_20270118T140000Z')

      expect(meeting?.type).toBe('recurring')
    })

    it.each(['', '/evt123', 'cal@example.com/'])(
      'rejects the malformed meeting id %j before any request',
      async (meetingId) => {
        await expect(makeProvider().getMeeting(meetingId)).rejects.toThrow(/Invalid Google Meet/)
        expect(mockFetch).not.toHaveBeenCalled()
      },
    )

    it('throws GoogleMeetApiError on a server error and reports it', async () => {
      queueToken()
      mockFetch.mockResolvedValueOnce(
        calendarError(503, 'backendError', 'Backend Error', 'UNAVAILABLE'),
      )

      await expect(makeProvider().getMeeting('evt123')).rejects.toBeInstanceOf(GoogleMeetApiError)
      expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
        bond: BOND,
        operation: 'getMeeting',
        error: { name: 'GoogleMeetHttp503' },
        detail: 'backendError',
      })
    })
  })

  describe('updateMeeting', () => {
    it('patches only the changed text fields without reading the event first', async () => {
      queueToken()
      mockFetch.mockResolvedValueOnce(jsonResponse(200, meetEvent({ summary: 'Renamed' })))

      const meeting = await makeProvider().updateMeeting('evt123', {
        topic: 'Renamed',
        agenda: 'New agenda',
        password: 'ignored',
      })

      expect(mockFetch).toHaveBeenCalledTimes(2)
      expect(sent(1).method).toBe('PATCH')
      expect(sent(1).url).toBe(`${EVENTS}/evt123?conferenceDataVersion=1`)
      expect(sent(1).headers.get('content-type')).toBe('application/json')
      expect(sentJson(1)).toEqual({ summary: 'Renamed', description: 'New agenda' })
      expect(meeting.topic).toBe('Renamed')
    })

    it('keeps the duration and time zone when only the start moves', async () => {
      queueToken()
      mockFetch.mockResolvedValueOnce(jsonResponse(200, meetEvent()))
      mockFetch.mockResolvedValueOnce(jsonResponse(200, meetEvent()))

      await makeProvider().updateMeeting('evt123', {
        startTime: new Date('2027-01-16T18:00:00Z'),
      })

      expect(sent(1).method).toBe('GET')
      expect(sent(1).url).toBe(`${EVENTS}/evt123`)
      expect(sent(2).method).toBe('PATCH')
      expect(sentJson(2)).toEqual({
        start: { dateTime: '2027-01-16T18:00:00.000Z', timeZone: 'America/New_York' },
        end: { dateTime: '2027-01-16T18:45:00.000Z', timeZone: 'America/New_York' },
      })
    })

    it('keeps the start when only the duration changes', async () => {
      queueToken()
      mockFetch.mockResolvedValueOnce(jsonResponse(200, meetEvent()))
      mockFetch.mockResolvedValueOnce(jsonResponse(200, meetEvent()))

      await makeProvider().updateMeeting('evt123', { durationMinutes: 90 })

      expect(sentJson(2)).toEqual({
        start: { dateTime: '2027-01-15T17:00:00.000Z', timeZone: 'America/New_York' },
        end: { dateTime: '2027-01-15T18:30:00.000Z', timeZone: 'America/New_York' },
      })
    })

    it('applies a new time zone to both ends and forwards settings.extra', async () => {
      queueToken()
      mockFetch.mockResolvedValueOnce(jsonResponse(200, meetEvent()))
      mockFetch.mockResolvedValueOnce(jsonResponse(200, meetEvent()))

      await makeProvider({ sendUpdates: 'externalOnly' }).updateMeeting('cal@example.com/evt123', {
        timezone: 'Europe/London',
        settings: { extra: { attendees: [{ email: 'new@example.com' }] } },
      })

      expect(sent(1).url).toBe(`${BASE}/calendars/cal%40example.com/events/evt123`)
      expect(sent(2).url).toBe(
        `${BASE}/calendars/cal%40example.com/events/evt123?conferenceDataVersion=1&sendUpdates=externalOnly`,
      )
      expect(sentJson(2)).toEqual({
        attendees: [{ email: 'new@example.com' }],
        start: { dateTime: '2027-01-15T17:00:00.000Z', timeZone: 'Europe/London' },
        end: { dateTime: '2027-01-15T17:45:00.000Z', timeZone: 'Europe/London' },
      })
    })

    it('reads the event instead of sending an empty patch', async () => {
      queueToken()
      mockFetch.mockResolvedValueOnce(jsonResponse(200, meetEvent()))

      const meeting = await makeProvider().updateMeeting('evt123', {})

      expect(mockFetch).toHaveBeenCalledTimes(2)
      expect(sent(1).method).toBe('GET')
      expect(meeting.id).toBe('evt123')
    })

    it('rejects an invalid duration before any request', async () => {
      await expect(makeProvider().updateMeeting('evt123', { durationMinutes: 0 })).rejects.toThrow(
        /durationMinutes/,
      )
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('throws GoogleMeetApiError when the event does not exist', async () => {
      queueToken()
      mockFetch.mockResolvedValueOnce(calendarError(404, 'notFound', 'Not Found', 'NOT_FOUND'))

      const error = await makeProvider()
        .updateMeeting('missing', { topic: 'X' })
        .catch((caught: unknown) => caught)

      expect(error).toBeInstanceOf(GoogleMeetApiError)
      expect(error).toMatchObject({ status: 404, code: 'notFound' })
      expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
        bond: BOND,
        operation: 'updateMeeting',
        error: { name: 'GoogleMeetHttp404' },
        detail: 'notFound',
      })
    })
  })

  describe('deleteMeeting', () => {
    it('deletes the event', async () => {
      queueToken()
      mockFetch.mockResolvedValueOnce(noContent())

      await expect(makeProvider().deleteMeeting('evt123')).resolves.toBeUndefined()

      expect(sent(1).method).toBe('DELETE')
      expect(sent(1).url).toBe(`${EVENTS}/evt123`)
      expect(sent(1).redirect).toBe('error')
      expect(sent(1).body).toBeUndefined()
    })

    it('deletes on the calendar named by a prefixed id, with sendUpdates', async () => {
      queueToken()
      mockFetch.mockResolvedValueOnce(noContent())

      await makeProvider({ sendUpdates: 'all' }).deleteMeeting('team@example.com/evt123')

      expect(sent(1).url).toBe(`${BASE}/calendars/team%40example.com/events/evt123?sendUpdates=all`)
    })

    it.each([404, 410])('is idempotent on %i', async (status) => {
      queueToken()
      mockFetch.mockResolvedValueOnce(
        calendarError(status, 'deleted', 'Resource has been deleted', 'NOT_FOUND'),
      )

      await expect(makeProvider().deleteMeeting('evt123')).resolves.toBeUndefined()
      expect(trackBondFailure).not.toHaveBeenCalled()
    })

    it('throws and reports other failures', async () => {
      queueToken()
      mockFetch.mockResolvedValueOnce(
        calendarError(403, 'forbidden', 'Forbidden', 'PERMISSION_DENIED'),
      )

      await expect(makeProvider().deleteMeeting('evt123')).rejects.toBeInstanceOf(
        GoogleMeetApiError,
      )
      expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
        bond: BOND,
        operation: 'deleteMeeting',
        error: { name: 'GoogleMeetHttp403' },
        detail: 'forbidden',
      })
    })
  })

  describe('listMeetings', () => {
    it('lists upcoming single events with a Meet link and passes the next page token', async () => {
      queueToken()
      mockFetch.mockResolvedValueOnce(
        jsonResponse(200, {
          kind: 'calendar#events',
          items: [
            meetEvent(),
            meetEvent({ id: 'plain', hangoutLink: undefined, conferenceData: undefined }),
            meetEvent({
              id: 'zoom',
              hangoutLink: undefined,
              conferenceData: {
                conferenceSolution: { key: { type: 'addOn' } },
                entryPoints: [{ entryPointType: 'video', uri: 'https://zoom.us/j/1' }],
              },
            }),
            meetEvent({ id: 'cancelled', status: 'cancelled' }),
            meetEvent({ id: 'evt456', summary: 'Second' }),
          ],
          nextPageToken: 'page-2',
        }),
      )

      const page = await makeProvider().listMeetings('me')

      const url = new URL(sent(1).url)
      expect(`${url.origin}${url.pathname}`).toBe(EVENTS)
      expect(Object.fromEntries(url.searchParams)).toEqual({
        singleEvents: 'true',
        orderBy: 'startTime',
        timeMin: '2027-01-10T12:00:00.000Z',
      })
      expect(page.meetings.map((m) => m.id)).toEqual(['evt123', 'evt456'])
      expect(page.nextPageToken).toBe('page-2')
    })

    it('forwards pageSize and pageToken', async () => {
      queueToken()
      mockFetch.mockResolvedValueOnce(jsonResponse(200, { items: [meetEvent()] }))

      const page = await makeProvider().listMeetings('me', { pageSize: 25, pageToken: 'page-2' })

      const params = new URL(sent(1).url).searchParams
      expect(params.get('maxResults')).toBe('25')
      expect(params.get('pageToken')).toBe('page-2')
      expect(page).not.toHaveProperty('nextPageToken')
    })

    it.each(['live', 'instant'] as const)(
      "lists meetings in progress for type '%s'",
      async (type) => {
        queueToken()
        mockFetch.mockResolvedValueOnce(jsonResponse(200, { items: [] }))

        await makeProvider().listMeetings('me', { type })

        const params = new URL(sent(1).url).searchParams
        expect(params.get('timeMin')).toBe('2027-01-10T12:00:00.000Z')
        expect(params.get('timeMax')).toBe('2027-01-10T12:00:00.001Z')
        expect(params.get('singleEvents')).toBe('true')
      },
    )

    it('lists recurring series (not their occurrences) for type recurring', async () => {
      queueToken()
      mockFetch.mockResolvedValueOnce(
        jsonResponse(200, {
          items: [
            meetEvent({ id: 'series', recurrence: ['RRULE:FREQ=WEEKLY'] }),
            meetEvent({ id: 'single' }),
          ],
        }),
      )

      const page = await makeProvider().listMeetings('me', { type: 'recurring' })

      const params = new URL(sent(1).url).searchParams
      expect(params.get('singleEvents')).toBe('false')
      expect(params.has('orderBy')).toBe(false)
      expect(page.meetings.map((m) => m.id)).toEqual(['series'])
      expect(page.meetings[0]?.type).toBe('recurring')
    })

    it('lists another calendar and returns prefixed ids', async () => {
      queueToken()
      mockFetch.mockResolvedValueOnce(jsonResponse(200, { items: [meetEvent()] }))

      const page = await makeProvider().listMeetings('team@example.com')

      expect(sent(1).url.startsWith(`${BASE}/calendars/team%40example.com/events?`)).toBe(true)
      expect(page.meetings[0]?.id).toBe('team@example.com/evt123')
    })

    it('tolerates a page without items', async () => {
      queueToken()
      mockFetch.mockResolvedValueOnce(jsonResponse(200, { kind: 'calendar#events' }))

      await expect(makeProvider().listMeetings('me')).resolves.toEqual({ meetings: [] })
    })

    it.each([0, -1, 2.5, Number.NaN])(
      'rejects pageSize %s before any request',
      async (pageSize) => {
        await expect(makeProvider().listMeetings('me', { pageSize })).rejects.toThrow(/pageSize/)
        expect(mockFetch).not.toHaveBeenCalled()
      },
    )
  })

  describe('vendor errors and telemetry', () => {
    it('normalizes a Calendar error into GoogleMeetApiError without statusCode/errorKey', async () => {
      queueToken()
      mockFetch.mockResolvedValueOnce(
        calendarError(403, 'forbidden', 'Insufficient Permission', 'PERMISSION_DENIED'),
      )

      const error = await makeProvider()
        .createMeeting({ topic: 'X', startTime: new Date(NOW) })
        .catch((caught: unknown) => caught)

      expect(error).toBeInstanceOf(GoogleMeetApiError)
      expect(error).toMatchObject({
        name: 'GoogleMeetApiError',
        status: 403,
        code: 'forbidden',
        source: 'calendar',
        body: {
          message: 'Insufficient Permission',
          reason: 'forbidden',
          status: 'PERMISSION_DENIED',
        },
        message: 'Google Calendar API error 403 (forbidden): Insufficient Permission',
      })
      expect(error).not.toHaveProperty('statusCode')
      expect(error).not.toHaveProperty('errorKey')
      expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
        bond: BOND,
        operation: 'createMeeting',
        error: { name: 'GoogleMeetHttp403' },
        detail: 'forbidden',
      })
    })

    it('quotes a shortened non-JSON body and reports without a detail', async () => {
      queueToken()
      mockFetch.mockResolvedValueOnce(
        new Response(`<html>Bad Gateway${'.'.repeat(1000)}</html>`, { status: 502 }),
      )

      const error = await makeProvider()
        .getMeeting('evt123')
        .catch((caught: unknown) => caught)

      expect(error).toBeInstanceOf(GoogleMeetApiError)
      const apiError = error as GoogleMeetApiError
      expect(apiError.status).toBe(502)
      expect(apiError.code).toBeUndefined()
      expect(apiError.body).toBeUndefined()
      expect(apiError.message).toMatch(/^Google Calendar API error 502: <html>Bad Gateway/)
      expect(apiError.message.length).toBeLessThan(400)
      expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
        bond: BOND,
        operation: 'getMeeting',
        error: { name: 'GoogleMeetHttp502' },
      })
    })

    it('reports and rethrows a network failure', async () => {
      queueToken()
      const networkError = new TypeError('fetch failed')
      mockFetch.mockRejectedValueOnce(networkError)

      await expect(makeProvider().listMeetings('me')).rejects.toBe(networkError)
      expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
        bond: BOND,
        operation: 'listMeetings',
        error: networkError,
      })
    })

    it('rejects and reports a 2xx body that is not a Calendar event', async () => {
      queueToken()
      mockFetch.mockResolvedValueOnce(new Response('<html>captive portal</html>', { status: 200 }))

      const error = await makeProvider()
        .createMeeting({ topic: 'X', startTime: new Date(NOW) })
        .catch((caught: unknown) => caught)

      expect(error).toBeInstanceOf(GoogleMeetApiError)
      expect(error).toMatchObject({ status: 200, code: 'invalidResponse' })
      expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
        bond: BOND,
        operation: 'createMeeting',
        error: { name: 'GoogleMeetHttp200' },
        detail: 'invalidResponse',
      })
    })

    it('clears the cached token after a 401 so the next call re-authenticates', async () => {
      queueToken('ya29.first')
      mockFetch.mockResolvedValueOnce(
        calendarError(401, 'authError', 'Invalid Credentials', 'UNAUTHENTICATED'),
      )
      queueToken('ya29.second')
      mockFetch.mockResolvedValueOnce(jsonResponse(200, meetEvent()))
      const meet = makeProvider()

      await expect(meet.getMeeting('evt123')).rejects.toMatchObject({ status: 401 })
      await expect(meet.getMeeting('evt123')).resolves.toMatchObject({ id: 'evt123' })

      expect(mockFetch).toHaveBeenCalledTimes(4)
      expect(sent(2).url).toBe(GOOGLE_MEET_DEFAULT_TOKEN_URL)
      expect(sent(3).headers.get('authorization')).toBe('Bearer ya29.second')
    })
  })

  describe('base URL', () => {
    it('honors GOOGLE_MEET_BASE_URL (trailing slashes trimmed), read per call', async () => {
      const meet = makeProvider()
      process.env.GOOGLE_MEET_BASE_URL = 'http://localhost:4010/calendar/v3//'
      queueToken()
      mockFetch.mockResolvedValueOnce(jsonResponse(200, meetEvent()))

      await meet.getMeeting('evt123')

      expect(sent(1).url).toBe('http://localhost:4010/calendar/v3/calendars/primary/events/evt123')
    })

    it('prefers config.baseUrl over GOOGLE_MEET_BASE_URL', async () => {
      process.env.GOOGLE_MEET_BASE_URL = 'http://env.example'
      queueToken()
      mockFetch.mockResolvedValueOnce(noContent())

      await makeProvider({ baseUrl: 'https://proxy.example/cal/' }).deleteMeeting('evt123')

      expect(sent(1).url).toBe('https://proxy.example/cal/calendars/primary/events/evt123')
    })

    it('uses the injected fetch instead of the global one', async () => {
      const injected = vi.fn<typeof fetch>()
      injected.mockResolvedValueOnce(jsonResponse(200, meetEvent()))

      await makeProvider({ accessToken: 'ya29.static', fetch: injected }).getMeeting('evt123')

      expect(injected).toHaveBeenCalledTimes(1)
      expect(mockFetch).not.toHaveBeenCalled()
    })
  })
})
