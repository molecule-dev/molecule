/**
 * iCalendar (RFC 5545) core interface for molecule.dev.
 *
 * Produces and reads `.ics` text: subscribable calendar feeds ("Add to
 * calendar" / webcal links), single-event downloads, and email meeting
 * invitations that Gmail, Outlook and Apple Calendar show with RSVP buttons.
 * Bond a provider such as `@molecule/api-icalendar-default` with
 * `setProvider()` at startup.
 *
 * @example
 * ```typescript
 * import { generate, generateInvite, parse, setProvider } from '@molecule/api-icalendar'
 * import { provider } from '@molecule/api-icalendar-default'
 *
 * setProvider(provider)
 *
 * // A subscribable feed: serve as `text/calendar; charset=utf-8`.
 * const feed = generate({
 *   name: 'Team events',
 *   refreshIntervalMinutes: 60,
 *   events: [
 *     {
 *       uid: 'event-42@example.com',
 *       summary: 'Quarterly review',
 *       start: '2026-05-01T10:00:00',
 *       end: '2026-05-01T11:00:00',
 *       timezone: 'America/New_York',
 *     },
 *     { uid: 'holiday-7@example.com', summary: 'Office closed', start: '2026-07-03', allDay: true },
 *   ],
 * })
 *
 * // An email invitation: attach as `text/calendar; method=REQUEST; charset=utf-8`.
 * const invite = generateInvite({
 *   uid: 'booking-981@example.com',
 *   sequence: 0,
 *   summary: 'Intro call',
 *   start: new Date('2026-05-04T15:00:00Z'),
 *   durationMinutes: 30,
 *   organizer: { email: 'host@example.com', name: 'Host' },
 *   attendees: [{ email: 'guest@example.org', name: 'Guest' }],
 * })
 *
 * // Reading .ics text (an upload, a fetched feed, an emailed invite).
 * const { events } = parse(feed)
 * ```
 *
 * @remarks
 * - **`uid` is the event's identity.** Calendar apps update an event only when
 *   the uid matches — derive it from your record id (`${id}@your-domain`) and
 *   reuse it for every update and the cancellation. A fresh uid per send
 *   creates duplicates; a uid shared by two events makes one vanish (the
 *   default bond rejects duplicates within one calendar).
 * - **Updates and cancellations need a higher `sequence`.** Store it with the
 *   event, start at `0`, and add one before every `generateInvite()` after the
 *   first — Outlook and Gmail ignore an update whose sequence is not higher.
 *   Cancel with `generateInvite(event, 'CANCEL')` and the same uid.
 * - **Times keep their meaning only in the right form.** A `Date` is an exact
 *   instant (written in UTC). A wall-clock time (`'2026-05-01T10:00:00'`) with
 *   `timezone` stays at 10:00 in that zone across DST — use that for local
 *   events and recurring meetings. Without `timezone` it is "floating" (10:00
 *   wherever the viewer is). Never send a server-local `Date` string.
 * - **All-day events use dates and an EXCLUSIVE end**: May 1 only is
 *   `start: '2026-05-01'` with no end (or `end: '2026-05-02'`).
 * - **Invites need `organizer` and at least one attendee.** Send the text as a
 *   `text/calendar; method=REQUEST; charset=utf-8` MIME part of the email
 *   (`method=CANCEL` for a cancellation) — mail clients show RSVP buttons only
 *   when the part carries the method. Send from the organizer's address so
 *   replies reach them.
 * - **Untrusted text is safe to pass.** Summary, description, names and
 *   locations are escaped; line breaks can never start a new property, and
 *   values that cannot be escaped (uid, email, time zone, rrule, url) are
 *   rejected with an error instead of written.
 * - **`parse()` is lenient** (any app's export, LF or CRLF, folded lines):
 *   `timezone` on a parsed event is always an IANA name (Outlook's Windows
 *   zone names are mapped; custom zones become `Date` instants), unknown
 *   properties are ignored, and events without a start are skipped. It throws
 *   only when the text contains no calendar at all.
 *
 * @e2e
 * Integration checklist — drive the real UI (live preview, no mocks), adapt
 * each item to this app's actual screens/flows, and check every box off one
 * by one. A box you can't check is an integration bug to fix — not a skip:
 * - [ ] The "Add to calendar" / download link returns `.ics` with content type
 *   `text/calendar`, and importing it shows each event at the right date AND
 *   local hour (no shift by the server's or UTC offset).
 * - [ ] An all-day event shows on exactly its days — not one day short, not
 *   spilling into the next day.
 * - [ ] Editing an event and re-downloading (or refreshing the subscribed
 *   feed) UPDATES the existing calendar entry instead of adding a duplicate.
 * - [ ] A sent invite shows RSVP buttons in the recipient's mail client; an
 *   update moves the existing entry; a cancellation removes it.
 * - [ ] Text with commas, semicolons, quotes, emoji and line breaks (title,
 *   location, notes) shows exactly as typed after import.
 * - [ ] Uploading a real `.ics` export (Google, Outlook, Apple) imports its
 *   events with the right times; a non-calendar file gets a clear error, not
 *   a crash.
 * - [ ] A user's feed URL lists only that user's events (unguessable token or
 *   auth), and another user's id in the URL returns nothing.
 *
 * @module
 */

export * from './browser-guard.js'
export * from './provider.js'
export * from './types.js'
