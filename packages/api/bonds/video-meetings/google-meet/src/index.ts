/**
 * Google Meet video meetings provider for molecule.dev.
 *
 * Implements the `@molecule/api-video-meetings` interface on the Google Calendar API v3:
 * every meeting is a Google Calendar event that carries a Google Meet link. The meeting's
 * `joinUrl` is the Meet link (`https://meet.google.com/abc-defg-hij`), `meetingCode` is the
 * Meet code, and `id` is the Calendar event id. `userId` is a Google Calendar ID: `'me'`
 * (the default) means the default calendar (`GOOGLE_MEET_CALENDAR_ID`, else the
 * authenticated user's `primary` calendar); any other value, such as a user's email or a
 * shared calendar id, is used as the calendar id, and meetings created there get the id
 * `<calendarId>/<eventId>`. Always store and pass back the `id` the provider returned.
 *
 * Meet has no join password, host start URL or room flags in the Calendar API:
 * `password`, `startUrl` and `hostVideo` / `participantVideo` / `joinBeforeHost` /
 * `muteUponEntry` / `waitingRoom` / `autoRecording` are never applied. Calendar-specific
 * event fields go in `settings.extra` and are copied onto the event verbatim: `attendees`
 * (`[{ email }]`), `recurrence` (RFC 5545 lines, REQUIRED for `type: 'recurring'`),
 * `visibility`, `location`, `guestsCanInviteOthers`, ….
 *
 * Credentials, read from the environment on every call (the first match wins):
 * `GOOGLE_MEET_SERVICE_ACCOUNT_JSON` (+ `GOOGLE_MEET_IMPERSONATE_EMAIL`), else
 * `GOOGLE_MEET_CLIENT_ID` + `GOOGLE_MEET_CLIENT_SECRET` + `GOOGLE_MEET_REFRESH_TOKEN`.
 * `createProvider({ accessToken })` uses a token you already have (for example, the
 * signed-in user's own Google token), and explicit config beats the environment. With no
 * credentials, the first call throws `configNotConfiguredError` (503).
 *
 * @example
 * ```typescript
 * import {
 *   createMeeting,
 *   deleteMeeting,
 *   getMeeting,
 *   listMeetings,
 *   setProvider,
 *   updateMeeting,
 * } from '@molecule/api-video-meetings'
 * import { createProvider } from '@molecule/api-video-meetings-google-meet'
 *
 * // Reads GOOGLE_MEET_* from the environment on each call.
 * setProvider(createProvider())
 *
 * const meeting = await createMeeting({
 *   topic: 'Quarterly review',
 *   startTime: new Date('2027-01-15T17:00:00Z'),
 *   durationMinutes: 45,
 *   timezone: 'America/New_York',
 *   settings: { extra: { attendees: [{ email: 'guest@example.com' }] } },
 * })
 * const joinUrl = meeting.joinUrl // https://meet.google.com/abc-defg-hij
 *
 * // A weekly series: recurrence lines travel through settings.extra.
 * const standup = await createMeeting({
 *   topic: 'Standup',
 *   type: 'recurring',
 *   startTime: new Date('2027-01-18T09:00:00-05:00'),
 *   durationMinutes: 15,
 *   timezone: 'America/New_York',
 *   settings: { extra: { recurrence: ['RRULE:FREQ=WEEKLY;BYDAY=MO,WE,FR;COUNT=30'] } },
 * })
 *
 * const moved = await updateMeeting(meeting.id, { startTime: new Date('2027-01-16T17:00:00Z') })
 * const again = await getMeeting(meeting.id) // null once deleted or cancelled
 * const page = await listMeetings('me', { pageSize: 20 })
 * const next = page.nextPageToken
 *   ? await listMeetings('me', { pageSize: 20, pageToken: page.nextPageToken })
 *   : undefined
 * await deleteMeeting(standup.id)
 * ```
 *
 * @remarks
 * - **Personal Gmail accounts: use the OAuth refresh token.** A service account cannot
 *   create Meet links on its own calendar (Google answers 400 "Invalid conference type
 *   value"); it needs Google Workspace domain-wide delegation for the
 *   `https://www.googleapis.com/auth/calendar.events` scope plus
 *   `GOOGLE_MEET_IMPERSONATE_EMAIL`.
 * - **Refresh tokens from an OAuth app left in "Testing" expire after 7 days** — calls then
 *   fail with `GoogleMeetApiError` code `invalid_grant`. Publish the consent screen.
 * - Exchanged access tokens are cached until 60 s before expiry (one exchange shared by
 *   concurrent calls); a 401 from Google clears the cache.
 * - Google errors throw `GoogleMeetApiError` (`status`, `code` such as `notFound`,
 *   `forbidden`, `rateLimitExceeded`, `invalid_grant`, and `body`). It deliberately has no
 *   `statusCode`, so the API answers 500 instead of echoing Google's status. An event
 *   created without a Meet link throws `GoogleMeetConferenceError` after the bond deletes
 *   that event.
 * - `listMeetings` returns meetings that have not ended yet (`type: 'live'`: in progress
 *   now; `type: 'recurring'`: recurring series), drops events without a Meet link, and so
 *   can return a page shorter than `pageSize` while `nextPageToken` is still set — keep
 *   following the token.
 * - An `instant` meeting is an event starting now; with no `durationMinutes`, every
 *   meeting lasts 60 minutes (Calendar events need an end). Recurring meetings without a
 *   `timezone` expand their rule in UTC.
 * - Changing `startTime` keeps the meeting's duration, and changing `durationMinutes` keeps
 *   its start. Attendees get no emails unless `createProvider({ sendUpdates: 'all' })`.
 * - `getMeeting` returns `null` for a missing (404/410) or cancelled event and for an
 *   event without a Meet link; `deleteMeeting` of a missing event resolves.
 *
 * @module
 */

export * from './browser-guard.js'
export * from './constants.js'
export * from './errors.js'
export * from './provider.js'
export * from './secrets.js'
export * from './types.js'
