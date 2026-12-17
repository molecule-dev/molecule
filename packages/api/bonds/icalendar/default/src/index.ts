/**
 * Default iCalendar provider for molecule.dev: a zero-dependency RFC 5545
 * generator and parser (with RFC 5546 iTIP invitations, RFC 6868 parameter
 * encoding and RFC 7986 calendar names).
 *
 * @example
 * ```typescript
 * import { generateInvite, parse, setProvider } from '@molecule/api-icalendar'
 * import { provider } from '@molecule/api-icalendar-default'
 *
 * setProvider(provider)
 *
 * const ics = generateInvite({
 *   uid: 'booking-981@example.com',
 *   sequence: 0,
 *   summary: 'Intro call',
 *   start: '2026-05-04T11:00:00',
 *   timezone: 'America/New_York',
 *   durationMinutes: 30,
 *   organizer: { email: 'host@example.com', name: 'Host' },
 *   attendees: [{ email: 'guest@example.org', name: 'Guest' }],
 *   alarms: [{ triggerMinutesBefore: 10 }],
 * })
 *
 * const { events } = parse(ics)
 * ```
 *
 * @remarks
 * - **Output is strict RFC 5545**: CRLF line endings, lines folded at 75
 *   UTF-8 octets without ever splitting a multi-byte character, TEXT values
 *   escaped (`\\`, `\;`, `\,`, `\n`), display names as quoted RFC 6868
 *   parameters, a `DTSTAMP` on every event, and a `VTIMEZONE` for every
 *   `TZID` used — built from the runtime's IANA database, as yearly `RRULE`
 *   observances when the zone follows one rule (else explicit `RDATE`s
 *   covering the events, and ten years past an open-ended recurrence).
 * - **Invalid input throws `ICalendarError`** (`code: 'invalid-input'`,
 *   `field: 'events[0].end'`) with the fix in the message: duplicate uids, an
 *   end not after start (all-day ends are exclusive), a `Date` for an all-day
 *   event, an unknown time zone, an `UNTIL` in the wrong form, a malformed
 *   rrule, url or email, an invite without organizer or attendees, an
 *   `EMAIL` reminder without an organizer. A uid, email, url, rrule or time
 *   zone containing a line break is refused, never written.
 * - **`generateInvite()` fills iTIP defaults**: `sequence: 0`, and on a
 *   `REQUEST` each attendee gets `ROLE=REQ-PARTICIPANT`,
 *   `PARTSTAT=NEEDS-ACTION`, `RSVP=TRUE` unless set. A `CANCEL` writes
 *   `STATUS:CANCELLED`.
 * - **`parse()` is lenient**: CRLF, LF or CR line endings, space- or
 *   tab-folded lines, a byte-order mark, lower-case names, unknown properties
 *   and components. `TZID`s resolve to IANA names directly, through global
 *   ids (`/mozilla.org/…/Europe/Berlin`) or Outlook's Windows names
 *   (`Pacific Standard Time`); any other zone is evaluated from the file's
 *   own `VTIMEZONE` and returned as a UTC `Date`. Floating times take the
 *   calendar's `X-WR-TIMEZONE` when it has one. Events without `DTSTART` are
 *   skipped; an event without `UID` gets a stable `missing-uid-<hash>`.
 *   `AUDIO` reminders come back as `DISPLAY`. It throws `ICalendarError`
 *   (`code: 'invalid-ics'`) only when the text holds no `VCALENDAR`.
 * - **Every parsed event goes straight back into `generate()`** (import a
 *   file, serve it as a feed): what the bond cannot write is left out — a
 *   malformed url or email, a `SEQUENCE` above 2147483647, an `RRULE` it
 *   cannot validate, an end not after the start, an all-day `DURATION` that
 *   is not whole days — an `UNTIL` is rewritten in the start's form, control
 *   characters are dropped from the uid, and an `EMAIL` reminder on an event
 *   without an organizer comes back as `DISPLAY`.
 * - Use `createProvider({ prodId, now })` for your own `PRODID` or a fixed
 *   `DTSTAMP` clock in tests.
 *
 * @module
 */

export * from './browser-guard.js'
export * from './errors.js'
export * from './provider.js'
export * from './types.js'
