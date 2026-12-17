/**
 * Google Calendar event ↔ molecule {@link Meeting} mapping, and the meeting-id format.
 *
 * Internal module — not re-exported from the package barrel.
 *
 * @module
 */

import type {
  CreateMeetingOptions,
  Meeting,
  MeetingSettings,
  MeetingType,
  UpdateMeetingOptions,
} from '@molecule/api-video-meetings'

import { isRecord, stringField } from './http.js'

/** Duration used when `durationMinutes` is omitted (Calendar events need an end time). */
export const DEFAULT_DURATION_MINUTES = 60

/** Private extended property that records the molecule meeting type on the event. */
export const MEETING_TYPE_PROPERTY = 'moleculeMeetingType'

/** Separator between a calendar id and an event id in a composite meeting id. */
const ID_SEPARATOR = '/'

/**
 * Event fields echoed back under `settings.extra` when Google returns them — the
 * Calendar-specific fields a caller is most likely to set through `settings.extra`.
 */
const ECHOED_EVENT_FIELDS = [
  'attendees',
  'recurrence',
  'visibility',
  'location',
  'guestsCanInviteOthers',
  'guestsCanModify',
  'guestsCanSeeOtherGuests',
] as const

/** A Calendar `EventDateTime`. */
export interface GoogleEventDateTime {
  dateTime?: string
  date?: string
  timeZone?: string
}

/** A conference entry point (video, phone, sip, more). */
export interface GoogleEntryPoint {
  entryPointType?: string
  uri?: string
}

/** A Calendar event's `conferenceData`. */
export interface GoogleConferenceData {
  conferenceId?: string
  entryPoints?: GoogleEntryPoint[]
  conferenceSolution?: { key?: { type?: string } }
  createRequest?: { requestId?: string; status?: { statusCode?: string } }
}

/** The Calendar event fields the bond reads (others pass through untyped). */
export interface GoogleCalendarEvent {
  id: string
  status?: string
  summary?: string
  description?: string
  start?: GoogleEventDateTime
  end?: GoogleEventDateTime
  hangoutLink?: string
  conferenceData?: GoogleConferenceData
  recurrence?: string[]
  recurringEventId?: string
  extendedProperties?: { private?: Record<string, string>; shared?: Record<string, string> }
  [field: string]: unknown
}

/** A Calendar `events.list` page. */
export interface GoogleEventList {
  items: GoogleCalendarEvent[]
  nextPageToken?: string
}

/** A meeting id split into its calendar and event parts. */
export interface MeetingLocation {
  calendarId: string
  eventId: string
}

/**
 * Narrows a response body to a Calendar event.
 * @param data - The parsed response body.
 * @returns The event, or `undefined` when the body has no string `id`.
 */
export const toEvent = (data: unknown): GoogleCalendarEvent | undefined =>
  isRecord(data) && typeof data.id === 'string' && data.id
    ? (data as GoogleCalendarEvent)
    : undefined

/**
 * Narrows a response body to an `events.list` page.
 * @param data - The parsed response body.
 * @returns The page (items without an id are dropped), or `undefined` for any other shape.
 */
export const toEventList = (data: unknown): GoogleEventList | undefined => {
  if (!isRecord(data)) return undefined
  if (data.items !== undefined && !Array.isArray(data.items)) return undefined
  const items: GoogleCalendarEvent[] = []
  for (const item of data.items ?? []) {
    const event = toEvent(item)
    if (event) items.push(event)
  }
  const nextPageToken = stringField(data.nextPageToken)
  return nextPageToken ? { items, nextPageToken } : { items }
}

/**
 * The event's Google Meet join URL: `hangoutLink`, else the video entry point of a
 * `hangoutsMeet` conference.
 * @param event - The Calendar event.
 * @returns The join URL, or `undefined` when the event has no Meet link.
 */
export function meetJoinUrl(event: GoogleCalendarEvent): string | undefined {
  if (event.hangoutLink) return event.hangoutLink
  const data = event.conferenceData
  if (data?.conferenceSolution?.key?.type !== 'hangoutsMeet') return undefined
  const video = data.entryPoints?.find((entry) => entry.entryPointType === 'video' && entry.uri)
  return video?.uri
}

/**
 * The status of the event's conference create request.
 * @param event - The Calendar event.
 * @returns `pending`, `success`, `failure`, or `undefined`.
 */
export const conferenceStatus = (event: GoogleCalendarEvent): string | undefined =>
  event.conferenceData?.createRequest?.status?.statusCode

/**
 * Builds the public meeting id: the bare event id on the default calendar, otherwise
 * `<calendarId>/<eventId>` (neither part can contain `/`).
 * @param location - Calendar and event ids.
 * @param defaultCalendarId - The provider's default calendar.
 * @returns The meeting id.
 */
export const composeMeetingId = (location: MeetingLocation, defaultCalendarId: string): string =>
  location.calendarId === defaultCalendarId
    ? location.eventId
    : `${location.calendarId}${ID_SEPARATOR}${location.eventId}`

/**
 * Splits a meeting id produced by {@link composeMeetingId}.
 * @param meetingId - The meeting id.
 * @param defaultCalendarId - The provider's default calendar.
 * @returns The calendar and event ids.
 * @throws {TypeError} When either part is empty.
 */
export function parseMeetingId(meetingId: string, defaultCalendarId: string): MeetingLocation {
  const at = meetingId.indexOf(ID_SEPARATOR)
  const location =
    at === -1
      ? { calendarId: defaultCalendarId, eventId: meetingId }
      : { calendarId: meetingId.slice(0, at), eventId: meetingId.slice(at + 1) }
  if (!location.calendarId || !location.eventId) {
    throw new TypeError(
      `Invalid Google Meet meeting id "${meetingId}": pass the id returned by createMeeting or listMeetings.`,
    )
  }
  return location
}

/**
 * Epoch milliseconds of an `EventDateTime` (`dateTime`, or an all-day `date`).
 * @param value - The event date-time.
 * @returns Epoch milliseconds, or `NaN` when absent or unparseable.
 */
const timeOf = (value: GoogleEventDateTime | undefined): number =>
  Date.parse(value?.dateTime ?? value?.date ?? '')

/**
 * The molecule meeting type of an event: recurring when it recurs, else the type recorded
 * at creation, else `scheduled`.
 * @param event - The Calendar event.
 * @returns The meeting type.
 */
function meetingTypeOf(event: GoogleCalendarEvent): MeetingType {
  if ((event.recurrence?.length ?? 0) > 0 || event.recurringEventId) return 'recurring'
  const recorded = event.extendedProperties?.private?.[MEETING_TYPE_PROPERTY]
  return recorded === 'instant' || recorded === 'recurring' ? recorded : 'scheduled'
}

/**
 * Collects the echoed Calendar fields into `settings.extra`.
 * @param event - The Calendar event.
 * @returns The settings, or `undefined` when no echoed field is present.
 */
function settingsOf(event: GoogleCalendarEvent): MeetingSettings | undefined {
  const extra: Record<string, unknown> = {}
  for (const field of ECHOED_EVENT_FIELDS) {
    if (event[field] !== undefined) extra[field] = event[field]
  }
  return Object.keys(extra).length > 0 ? { extra } : undefined
}

/**
 * Maps a Calendar event onto the normalized molecule {@link Meeting}.
 * @param event - The Calendar event.
 * @param calendarId - The calendar the event lives on.
 * @param defaultCalendarId - The provider's default calendar.
 * @returns The meeting (`joinUrl` is empty when the event has no Meet link).
 */
export function mapEvent(
  event: GoogleCalendarEvent,
  calendarId: string,
  defaultCalendarId: string,
): Meeting {
  const meeting: Meeting = {
    id: composeMeetingId({ calendarId, eventId: event.id }, defaultCalendarId),
    topic: event.summary ?? '',
    joinUrl: meetJoinUrl(event) ?? '',
    type: meetingTypeOf(event),
  }
  const code = event.conferenceData?.conferenceId
  if (code) meeting.meetingCode = code
  const startMs = timeOf(event.start)
  const endMs = timeOf(event.end)
  if (!Number.isNaN(startMs)) meeting.startTime = new Date(startMs)
  if (!Number.isNaN(startMs) && !Number.isNaN(endMs) && endMs >= startMs) {
    meeting.durationMinutes = Math.round((endMs - startMs) / 60_000)
  }
  if (event.description !== undefined) meeting.agenda = event.description
  const timeZone = event.start?.timeZone
  if (timeZone) meeting.timezone = timeZone
  const settings = settingsOf(event)
  if (settings) meeting.settings = settings
  return meeting
}

/**
 * Validates an optional start time.
 * @param value - The start time.
 * @throws {TypeError} When it is not a valid `Date`.
 */
function assertValidStart(value: Date | undefined): void {
  if (value !== undefined && (!(value instanceof Date) || Number.isNaN(value.getTime()))) {
    throw new TypeError('startTime must be a valid Date.')
  }
}

/**
 * Validates an optional duration.
 * @param value - The duration in minutes.
 * @throws {TypeError} When it is not a positive finite number.
 */
function assertValidDuration(value: number | undefined): void {
  if (value !== undefined && !(Number.isFinite(value) && value > 0)) {
    throw new TypeError('durationMinutes must be a positive number of minutes.')
  }
}

/**
 * Reads `settings.extra.recurrence` (RFC 5545 `RRULE`/`EXDATE`/`RDATE` lines).
 * @param extra - `settings.extra`.
 * @returns The recurrence lines, or `undefined` when absent.
 * @throws {TypeError} When present but not a non-empty array of strings.
 */
function recurrenceOf(extra: Record<string, unknown> | undefined): string[] | undefined {
  const value = extra?.recurrence
  if (value === undefined) return undefined
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    !value.every((line) => typeof line === 'string')
  ) {
    throw new TypeError(
      "settings.extra.recurrence must be a non-empty array of RFC 5545 lines, e.g. ['RRULE:FREQ=WEEKLY;COUNT=10'].",
    )
  }
  return value
}

/**
 * Validates the shared fields of create and update options.
 * @param options - Create or update options.
 * @throws {TypeError} On an invalid start time, duration or recurrence.
 */
export function assertValidOptions(options: CreateMeetingOptions | UpdateMeetingOptions): void {
  assertValidStart(options.startTime)
  assertValidDuration(options.durationMinutes)
  recurrenceOf(options.settings?.extra)
}

/**
 * Builds an `EventDateTime`.
 * @param epochMs - The instant.
 * @param timeZone - Optional IANA time zone.
 * @returns The event date-time.
 */
const dateTimeOf = (epochMs: number, timeZone: string | undefined): GoogleEventDateTime =>
  timeZone
    ? { dateTime: new Date(epochMs).toISOString(), timeZone }
    : { dateTime: new Date(epochMs).toISOString() }

/**
 * Merges the molecule meeting type into any caller-supplied `extendedProperties`.
 * @param existing - `settings.extra.extendedProperties`, if any.
 * @param type - The meeting type to record.
 * @returns The merged extended properties.
 */
function withMeetingType(existing: unknown, type: MeetingType): Record<string, unknown> {
  const properties = isRecord(existing) ? existing : {}
  const privateProperties = isRecord(properties.private) ? properties.private : {}
  return { ...properties, private: { ...privateProperties, [MEETING_TYPE_PROPERTY]: type } }
}

/**
 * Builds the `events.insert` body for a new Meet meeting. `settings.extra` fields are
 * copied onto the event first; the normalized fields and the Meet conference request
 * always win. Meet has no join password or meeting-room flags in the Calendar API, so
 * `password` and the boolean/recording settings are ignored.
 * @param options - Create options (already validated).
 * @param nowMs - Current epoch milliseconds (start of an instant meeting).
 * @param requestId - Idempotency key for the conference create request.
 * @returns The request body.
 * @throws {TypeError} When `type: 'recurring'` has no `settings.extra.recurrence`.
 */
export function buildCreateBody(
  options: CreateMeetingOptions,
  nowMs: number,
  requestId: string,
): Record<string, unknown> {
  const extra = options.settings?.extra
  const recurrence = recurrenceOf(extra)
  const type: MeetingType =
    options.type ?? (recurrence ? 'recurring' : options.startTime ? 'scheduled' : 'instant')
  if (type === 'recurring' && !recurrence) {
    throw new TypeError(
      "Google Meet recurring meetings need settings.extra.recurrence, e.g. { recurrence: ['RRULE:FREQ=WEEKLY;COUNT=10'] }.",
    )
  }
  const startMs = options.startTime?.getTime() ?? nowMs
  const endMs = startMs + (options.durationMinutes ?? DEFAULT_DURATION_MINUTES) * 60_000
  // Google requires a time zone on recurring events (the rule is expanded in it).
  const timeZone = options.timezone ?? (recurrence ? 'UTC' : undefined)

  const body: Record<string, unknown> = { ...extra }
  body.summary = options.topic
  if (options.agenda !== undefined) body.description = options.agenda
  body.start = dateTimeOf(startMs, timeZone)
  body.end = dateTimeOf(endMs, timeZone)
  body.conferenceData = {
    createRequest: { requestId, conferenceSolutionKey: { type: 'hangoutsMeet' } },
  }
  body.extendedProperties = withMeetingType(extra?.extendedProperties, type)
  return body
}

/**
 * Whether an update changes the event's timing (and so needs the current event first).
 * @param patch - Update options.
 * @returns `true` when `startTime`, `durationMinutes` or `timezone` is set.
 */
export const changesTiming = (patch: UpdateMeetingOptions): boolean =>
  patch.startTime !== undefined ||
  patch.durationMinutes !== undefined ||
  patch.timezone !== undefined

/**
 * Builds the `events.patch` body. Timing changes are written as complete `start`/`end`
 * pairs computed against the current event, so a new start keeps the meeting's duration
 * and a new duration keeps its start.
 * @param patch - Update options (already validated).
 * @param current - The current event; required when {@link changesTiming} is true.
 * @returns The request body (empty when nothing changes).
 * @throws {TypeError} When the current event has no start time to keep.
 */
export function buildPatchBody(
  patch: UpdateMeetingOptions,
  current: GoogleCalendarEvent | undefined,
): Record<string, unknown> {
  const body: Record<string, unknown> = { ...patch.settings?.extra }
  if (patch.topic !== undefined) body.summary = patch.topic
  if (patch.agenda !== undefined) body.description = patch.agenda
  if (current && changesTiming(patch)) {
    const currentStart = timeOf(current.start)
    const currentEnd = timeOf(current.end)
    const startMs = patch.startTime?.getTime() ?? currentStart
    if (Number.isNaN(startMs)) {
      throw new TypeError(
        'This Google Calendar event has no start time to keep; pass startTime with the change.',
      )
    }
    const durationMs =
      patch.durationMinutes !== undefined
        ? patch.durationMinutes * 60_000
        : !Number.isNaN(currentEnd) && currentEnd > currentStart
          ? currentEnd - currentStart
          : DEFAULT_DURATION_MINUTES * 60_000
    const timeZone = patch.timezone ?? current.start?.timeZone
    body.start = dateTimeOf(startMs, timeZone)
    body.end = dateTimeOf(startMs + durationMs, timeZone)
  }
  return body
}
