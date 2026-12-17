/**
 * Google Meet implementation of the molecule {@link VideoMeetingsProvider} interface.
 *
 * Google Meet links are created through the Google Calendar API v3: each meeting is a
 * calendar event inserted with `conferenceDataVersion=1` and a `hangoutsMeet` conference
 * create request. REST via `fetch`, zero external dependencies.
 *
 * @module
 */

import { randomUUID } from 'node:crypto'

// Side-effect import: registers this bond's secret definitions so the
// runtime registry is populated even when provider.js is imported directly
// (not through the package barrel).
import './secrets.js'

import { trackBondFailure } from '@molecule/api-analytics'
import type {
  CreateMeetingOptions,
  ListMeetingsOptions,
  Meeting,
  MeetingPage,
  UpdateMeetingOptions,
  VideoMeetingsProvider,
} from '@molecule/api-video-meetings'

import { createTokenSource } from './auth.js'
import { GOOGLE_MEET_DEFAULT_BASE_URL } from './constants.js'
import { GoogleMeetApiError, GoogleMeetConferenceError } from './errors.js'
import {
  assertValidOptions,
  buildCreateBody,
  buildPatchBody,
  changesTiming,
  conferenceStatus,
  type GoogleCalendarEvent,
  mapEvent,
  type MeetingLocation,
  meetJoinUrl,
  parseMeetingId,
  toEvent,
  toEventList,
} from './events.js'
import { BOND_ID, sendVendorRequest } from './http.js'
import type { GoogleMeetVideoMeetingsConfig } from './types.js'

/** The default calendar when neither config nor `GOOGLE_MEET_CALENDAR_ID` names one. */
const PRIMARY_CALENDAR = 'primary'

/** Query parameters of one Calendar request (`undefined` values are skipped). */
type Query = Record<string, string | undefined>

/** One Calendar API call. */
interface CalendarCall<T> {
  operation: string
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE'
  path: string
  query?: Query
  body?: Record<string, unknown>
  parse: (data: unknown) => T | undefined
}

/**
 * Parses an empty (`204 No Content`) delete response.
 * @returns Always `true`.
 */
const parseDeleted = (): true => true

/**
 * Creates a Google Meet–backed {@link VideoMeetingsProvider}. Nothing is read or validated
 * up front: credentials, the base URL and the default calendar are resolved from `config`
 * and `process.env` on every call, so a missing credential surfaces on the first call as
 * `configNotConfiguredError` (503) rather than at startup.
 *
 * `userId` (createMeeting / listMeetings) is a Google Calendar ID: `'me'` (the default)
 * means the default calendar (`config.calendarId`, `GOOGLE_MEET_CALENDAR_ID`, else
 * `'primary'`); any other value, such as a user's email or a shared calendar id, is used
 * as the calendar id. Meeting ids on the default calendar are the bare event id; on any
 * other calendar they are `<calendarId>/<eventId>`, and getMeeting / updateMeeting /
 * deleteMeeting accept both forms.
 *
 * @param config - Provider configuration; every field is optional.
 * @returns A `VideoMeetingsProvider` backed by Google Calendar + Google Meet.
 */
export function createProvider(config: GoogleMeetVideoMeetingsConfig = {}): VideoMeetingsProvider {
  const now = config.now ?? Date.now
  const fetchImpl = (): typeof fetch => config.fetch ?? globalThis.fetch
  const tokens = createTokenSource({ config, fetchImpl, now })

  /**
   * Resolves the default calendar id (per call).
   * @returns The calendar id.
   */
  const defaultCalendarId = (): string =>
    config.calendarId || process.env.GOOGLE_MEET_CALENDAR_ID || PRIMARY_CALENDAR

  /**
   * Resolves the API base URL (per call), without a trailing slash.
   * @returns The base URL.
   */
  const baseUrl = (): string =>
    (config.baseUrl || process.env.GOOGLE_MEET_BASE_URL || GOOGLE_MEET_DEFAULT_BASE_URL).replace(
      /\/+$/,
      '',
    )

  /**
   * Maps a `userId` onto a calendar id.
   * @param userId - `'me'`, `undefined`, or a calendar id.
   * @returns The calendar id.
   */
  const calendarFor = (userId: string | undefined): string =>
    !userId || userId === 'me' ? defaultCalendarId() : userId

  /**
   * Builds the events collection or event path.
   * @param calendarId - The calendar id.
   * @param eventId - Optional event id.
   * @returns The URL path.
   */
  const eventsPath = (calendarId: string, eventId?: string): string =>
    `/calendars/${encodeURIComponent(calendarId)}/events` +
    (eventId === undefined ? '' : `/${encodeURIComponent(eventId)}`)

  /**
   * Builds the request URL.
   * @param path - The API path.
   * @param query - Query parameters.
   * @returns The absolute URL.
   */
  const urlFor = (path: string, query: Query | undefined): string => {
    const params = new URLSearchParams()
    for (const [name, value] of Object.entries(query ?? {})) {
      if (value !== undefined) params.set(name, value)
    }
    const qs = params.toString()
    return `${baseUrl()}${path}${qs ? `?${qs}` : ''}`
  }

  /**
   * Performs an authenticated Calendar request where 404/410 mean "not there".
   * @param call - The request description.
   * @param allowMissing - `true`.
   * @returns The parsed body, or `undefined` for a 404/410.
   */
  function calendarRequest<T>(call: CalendarCall<T>, allowMissing: true): Promise<T | undefined>
  /**
   * Performs an authenticated Calendar request where every non-2xx response throws.
   * @param call - The request description.
   * @param allowMissing - `false`.
   * @returns The parsed body.
   */
  function calendarRequest<T>(call: CalendarCall<T>, allowMissing: false): Promise<T>
  /**
   * Performs an authenticated Calendar request through the vendor boundary. A 401 clears
   * the cached access token so the next call exchanges a fresh one.
   * @param call - The request description.
   * @param allowMissing - Whether 404/410 resolve to `undefined`.
   * @returns The parsed body, or `undefined` for an allowed 404/410.
   */
  async function calendarRequest<T>(
    call: CalendarCall<T>,
    allowMissing: boolean,
  ): Promise<T | undefined> {
    const token = await tokens.getAccessToken()
    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
      Accept: 'application/json',
    }
    if (call.body !== undefined) headers['Content-Type'] = 'application/json'
    const request = {
      source: 'calendar' as const,
      operation: call.operation,
      url: urlFor(call.path, call.query),
      init: {
        method: call.method,
        headers,
        ...(call.body !== undefined ? { body: JSON.stringify(call.body) } : {}),
      },
      fetchImpl: fetchImpl(),
      parse: call.parse,
    }
    try {
      return allowMissing
        ? await sendVendorRequest({ ...request, allowMissing: true })
        : await sendVendorRequest(request)
    } catch (error) {
      if (error instanceof GoogleMeetApiError && error.status === 401) tokens.invalidate()
      throw error
    }
  }

  /**
   * Fetches one event.
   * @param operation - The bond operation (for telemetry).
   * @param location - Calendar and event ids.
   * @returns The event, or `undefined` when Google answers 404/410.
   */
  const fetchEvent = (
    operation: string,
    location: MeetingLocation,
  ): Promise<GoogleCalendarEvent | undefined> =>
    calendarRequest(
      {
        operation,
        method: 'GET',
        path: eventsPath(location.calendarId, location.eventId),
        parse: toEvent,
      },
      true,
    )

  /**
   * Fetches one event that must exist.
   * @param operation - The bond operation (for telemetry).
   * @param location - Calendar and event ids.
   * @returns The event.
   */
  const fetchExistingEvent = (
    operation: string,
    location: MeetingLocation,
  ): Promise<GoogleCalendarEvent> =>
    calendarRequest(
      {
        operation,
        method: 'GET',
        path: eventsPath(location.calendarId, location.eventId),
        parse: toEvent,
      },
      false,
    )

  /**
   * Deletes an event; 404/410 count as already deleted.
   * @param operation - The bond operation (for telemetry).
   * @param location - Calendar and event ids.
   */
  const removeEvent = async (operation: string, location: MeetingLocation): Promise<void> => {
    await calendarRequest(
      {
        operation,
        method: 'DELETE',
        path: eventsPath(location.calendarId, location.eventId),
        query: { sendUpdates: config.sendUpdates },
        parse: parseDeleted,
      },
      true,
    )
  }

  /**
   * Rejects an event that came back without a Meet link: reports it, deletes the linkless
   * event (best effort), and throws.
   * @param event - The created event.
   * @param calendarId - Its calendar.
   * @returns Never returns.
   * @throws {GoogleMeetConferenceError} Always.
   */
  async function rejectLinklessEvent(
    event: GoogleCalendarEvent,
    calendarId: string,
  ): Promise<never> {
    const status = conferenceStatus(event)
    const error = new GoogleMeetConferenceError(event.id, status)
    trackBondFailure({
      bond: BOND_ID,
      operation: 'createMeeting',
      error: { name: 'GoogleMeetConferenceError' },
      ...(status ? { detail: status } : {}),
    })
    try {
      await removeEvent('createMeeting', { calendarId, eventId: event.id })
    } catch (_error) {
      // Intentional: the conference error below is the actionable failure, and the failed
      // cleanup request was already reported by the vendor boundary.
    }
    throw error
  }

  const provider: VideoMeetingsProvider = {
    async createMeeting(options: CreateMeetingOptions, userId = 'me'): Promise<Meeting> {
      assertValidOptions(options)
      const calendarId = calendarFor(userId)
      const body = buildCreateBody(options, now(), randomUUID())
      let event = await calendarRequest(
        {
          operation: 'createMeeting',
          method: 'POST',
          path: eventsPath(calendarId),
          query: { conferenceDataVersion: '1', sendUpdates: config.sendUpdates },
          body,
          parse: toEvent,
        },
        false,
      )
      if (!meetJoinUrl(event) && conferenceStatus(event) === 'pending') {
        // Meet conferences are created asynchronously; read the event once more.
        event = (await fetchEvent('createMeeting', { calendarId, eventId: event.id })) ?? event
      }
      if (!meetJoinUrl(event)) return rejectLinklessEvent(event, calendarId)
      return mapEvent(event, calendarId, defaultCalendarId())
    },

    async getMeeting(meetingId: string): Promise<Meeting | null> {
      const defaultCalendar = defaultCalendarId()
      const location = parseMeetingId(meetingId, defaultCalendar)
      const event = await fetchEvent('getMeeting', location)
      if (!event || event.status === 'cancelled' || !meetJoinUrl(event)) return null
      return mapEvent(event, location.calendarId, defaultCalendar)
    },

    async updateMeeting(meetingId: string, patch: UpdateMeetingOptions): Promise<Meeting> {
      assertValidOptions(patch)
      const defaultCalendar = defaultCalendarId()
      const location = parseMeetingId(meetingId, defaultCalendar)
      const current = changesTiming(patch)
        ? await fetchExistingEvent('updateMeeting', location)
        : undefined
      const body = buildPatchBody(patch, current)
      if (Object.keys(body).length === 0) {
        const unchanged = current ?? (await fetchExistingEvent('updateMeeting', location))
        return mapEvent(unchanged, location.calendarId, defaultCalendar)
      }
      const updated = await calendarRequest(
        {
          operation: 'updateMeeting',
          method: 'PATCH',
          path: eventsPath(location.calendarId, location.eventId),
          query: { conferenceDataVersion: '1', sendUpdates: config.sendUpdates },
          body,
          parse: toEvent,
        },
        false,
      )
      return mapEvent(updated, location.calendarId, defaultCalendar)
    },

    async deleteMeeting(meetingId: string): Promise<void> {
      await removeEvent('deleteMeeting', parseMeetingId(meetingId, defaultCalendarId()))
    },

    async listMeetings(userId: string, options: ListMeetingsOptions = {}): Promise<MeetingPage> {
      const { pageSize, pageToken } = options
      if (pageSize !== undefined && !(Number.isInteger(pageSize) && pageSize > 0)) {
        throw new TypeError('pageSize must be a positive integer.')
      }
      const calendarId = calendarFor(userId)
      const type = options.type ?? 'scheduled'
      const nowMs = now()
      const recurringOnly = type === 'recurring'
      const liveOnly = type === 'live' || type === 'instant'
      const page = await calendarRequest(
        {
          operation: 'listMeetings',
          method: 'GET',
          path: eventsPath(calendarId),
          query: {
            // Recurring meetings are listed as their series; everything else as single,
            // time-ordered occurrences that have not ended yet.
            singleEvents: recurringOnly ? 'false' : 'true',
            orderBy: recurringOnly ? undefined : 'startTime',
            timeMin: new Date(nowMs).toISOString(),
            timeMax: liveOnly ? new Date(nowMs + 1).toISOString() : undefined,
            maxResults: pageSize === undefined ? undefined : String(pageSize),
            pageToken,
          },
          parse: toEventList,
        },
        false,
      )
      const defaultCalendar = defaultCalendarId()
      const meetings = page.items
        .filter(
          (event) =>
            event.status !== 'cancelled' &&
            meetJoinUrl(event) !== undefined &&
            (!recurringOnly || (event.recurrence?.length ?? 0) > 0),
        )
        .map((event) => mapEvent(event, calendarId, defaultCalendar))
      return page.nextPageToken ? { meetings, nextPageToken: page.nextPageToken } : { meetings }
    },
  }

  return provider
}

/**
 * The default Google Meet provider, configured entirely from the environment
 * (`GOOGLE_MEET_*` variables, read on each call). Bond it with
 * `setProvider(provider)` from `@molecule/api-video-meetings`, or call
 * {@link createProvider} for explicit configuration.
 */
export const provider: VideoMeetingsProvider = createProvider()
