/**
 * Errors thrown by the Google Meet video-meetings bond.
 *
 * @module
 */

import type { GoogleMeetErrorBody } from './types.js'

/** The longest slice of a non-JSON response body quoted in an error message. */
const MAX_RAW_BODY_IN_MESSAGE = 300

/** Which Google endpoint answered: the Calendar API or the OAuth token endpoint. */
export type GoogleMeetErrorSource = 'calendar' | 'oauth'

/**
 * A non-2xx (or unreadable) response from the Google Calendar API or Google's OAuth token
 * endpoint.
 *
 * `status` is the HTTP status, `code` the machine-readable reason (`notFound`,
 * `forbidden`, `rateLimitExceeded`, `invalid_grant`, …) when the body carried one, and
 * `body` the parsed error body. Deliberately NOT tagged with `statusCode` / `errorKey`:
 * Google's status describes OUR request to Google (a 401 is a bad token, a 403 a missing
 * scope), not the caller's request to the app, so the API middleware must fall through to
 * its generic 500 rather than echo it.
 */
export class GoogleMeetApiError extends Error {
  /** HTTP status of the Google response. */
  readonly status: number
  /** Google's machine-readable error reason, when present. */
  readonly code: string | undefined
  /** The parsed error body, when the response was JSON. */
  readonly body: GoogleMeetErrorBody | undefined
  /** Which Google endpoint answered. */
  readonly source: GoogleMeetErrorSource

  /**
   * Builds the error from a failed Google response.
   * @param source - Which Google endpoint answered.
   * @param status - HTTP status of the response.
   * @param body - The parsed error body, if the response was JSON.
   * @param rawBody - The raw response text (quoted, shortened, when the body had no message).
   */
  constructor(
    source: GoogleMeetErrorSource,
    status: number,
    body: GoogleMeetErrorBody | undefined,
    rawBody: string,
  ) {
    const label = source === 'oauth' ? 'Google OAuth token' : 'Google Calendar API'
    const detail =
      body?.message ?? (rawBody.trim().slice(0, MAX_RAW_BODY_IN_MESSAGE) || 'no response body')
    super(`${label} error ${status}${body?.reason ? ` (${body.reason})` : ''}: ${detail}`)
    this.name = 'GoogleMeetApiError'
    this.status = status
    this.code = body?.reason
    this.body = body
    this.source = source
  }
}

/**
 * Google Calendar created the event but attached no Google Meet link. The bond deletes the
 * linkless event before throwing, so no orphan stays on the calendar.
 *
 * Usually the calendar's account cannot create Meet conferences: a service account needs
 * Google Workspace domain-wide delegation and `GOOGLE_MEET_IMPERSONATE_EMAIL`, and Meet must
 * be enabled for the Workspace user.
 */
export class GoogleMeetConferenceError extends Error {
  /** The Calendar event id that came back without a Meet link (empty when Google sent none). */
  readonly eventId: string
  /** Google's conference create status (`pending`, `failure`), when present. */
  readonly conferenceStatus: string | undefined

  /**
   * Builds the error for an event created without a Google Meet link.
   * @param eventId - The Calendar event id, or an empty string.
   * @param conferenceStatus - `conferenceData.createRequest.status.statusCode`, if any.
   */
  constructor(eventId: string, conferenceStatus: string | undefined) {
    super(
      `Google Calendar created event ${eventId || '(no id)'} without a Google Meet link ` +
        `(conference status: ${conferenceStatus ?? 'missing'}). Check that the calendar's ` +
        'account can create Google Meet conferences: a service account needs Google Workspace ' +
        'domain-wide delegation and GOOGLE_MEET_IMPERSONATE_EMAIL.',
    )
    this.name = 'GoogleMeetConferenceError'
    this.eventId = eventId
    this.conferenceStatus = conferenceStatus
  }
}
