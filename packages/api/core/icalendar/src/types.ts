/**
 * Type definitions for the iCalendar (RFC 5545) core interface.
 *
 * One shape describes an event both ways: the events you pass to
 * `generate()` / `generateInvite()` and the events `parse()` returns.
 *
 * @module
 */

/**
 * iTIP (RFC 5546) method of a calendar object.
 *
 * - `PUBLISH` — a read-only feed or a downloadable `.ics` file (no RSVP).
 * - `REQUEST` — a meeting invitation, or an update to one (bump `sequence`).
 * - `REPLY` — an attendee's RSVP back to the organizer.
 * - `CANCEL` — the organizer cancels a meeting (bump `sequence`).
 */
export type ICalMethod = 'PUBLISH' | 'REQUEST' | 'REPLY' | 'CANCEL'

/**
 * Status of an event (`STATUS` property).
 */
export type ICalEventStatus = 'TENTATIVE' | 'CONFIRMED' | 'CANCELLED'

/**
 * A meeting participant (`ATTENDEE` property).
 */
export interface ICalAttendee {
  /** Email address (written as a `mailto:` URI; a leading `mailto:` is accepted). */
  email: string
  /** Display name (`CN` parameter). */
  name?: string
  /** Participation role (`ROLE`). RFC 5545 default: `REQ-PARTICIPANT`. */
  role?: 'REQ-PARTICIPANT' | 'OPT-PARTICIPANT' | 'CHAIR' | 'NON-PARTICIPANT'
  /** Participation status (`PARTSTAT`). RFC 5545 default: `NEEDS-ACTION`. */
  partstat?: 'NEEDS-ACTION' | 'ACCEPTED' | 'DECLINED' | 'TENTATIVE'
  /** Whether the organizer asks this attendee to reply (`RSVP`). */
  rsvp?: boolean
}

/**
 * A reminder attached to an event (`VALARM` component).
 */
export interface ICalAlarm {
  /**
   * Minutes BEFORE the event start at which the reminder fires (`15` = 15
   * minutes before). `0` fires at the start; a negative number fires after it.
   */
  triggerMinutesBefore: number
  /** Reminder text. A `DISPLAY` reminder without one shows the event summary. */
  description?: string
  /**
   * `DISPLAY` (default) shows a notification; `EMAIL` mails the event's
   * organizer, so an `EMAIL` reminder needs `event.organizer`.
   */
  action?: 'DISPLAY' | 'EMAIL'
}

/**
 * A calendar event (`VEVENT` component).
 *
 * **Times.** `start` / `end` take one of four forms, and `parse()` returns the
 * same four:
 *
 * | Form | Value you pass / `parse()` returns | Written as |
 * | --- | --- | --- |
 * | Exact instant | a `Date` (or an ISO string with `Z` / an offset) | `DTSTART:20260501T140000Z` |
 * | Wall-clock time in a zone | `'2026-05-01T10:00:00'` + `timezone: 'America/New_York'` | `DTSTART;TZID=America/New_York:20260501T100000` |
 * | Floating (same clock time everywhere) | `'2026-05-01T10:00:00'`, no `timezone` | `DTSTART:20260501T100000` |
 * | All-day | `'2026-05-01'` (+ `allDay: true`) | `DTSTART;VALUE=DATE:20260501` |
 *
 * A `Date` with a `timezone` is written as that instant's wall-clock time in
 * the zone. **All-day `end` is EXCLUSIVE**: a one-day event on May 1 has
 * `end: '2026-05-02'` (or no `end` at all).
 */
export interface ICalEvent {
  /**
   * Globally unique, STABLE id (`UID`). Reuse the same uid for every update
   * and the cancellation of one event — calendar apps match on it, and a new
   * uid shows up as a duplicate event. Derive it from your record id, e.g.
   * `` `${booking.id}@example.com` ``.
   */
  uid: string
  /** Event title (`SUMMARY`). */
  summary: string
  /** Start: a `Date`, an ISO date-time string, or `YYYY-MM-DD` for all-day. */
  start: Date | string
  /**
   * End, in the same form as `start` (exclusive for all-day events). Give
   * `end` OR `durationMinutes`, not both; with neither, a timed event is a
   * point in time and an all-day event lasts one day.
   */
  end?: Date | string
  /** Duration in minutes (`DURATION`), instead of `end`. Whole days for all-day events. */
  durationMinutes?: number
  /** All-day event. A `YYYY-MM-DD` start is all-day even without this flag. */
  allDay?: boolean
  /**
   * IANA time zone (`America/New_York`) for `start` / `end`. Falls back to
   * the calendar's `timezone`. `parse()` always returns an IANA name here (or
   * converts the time to a `Date`).
   */
  timezone?: string
  /** Longer notes (`DESCRIPTION`); newlines are kept. */
  description?: string
  /** Where the event happens (`LOCATION`). */
  location?: string
  /** A link for the event (`URL`), e.g. its page in your app. */
  url?: string
  /** Who organizes the event (`ORGANIZER`). Required for invites. */
  organizer?: { email: string; name?: string }
  /** Participants (`ATTENDEE`). At least one is required for invites. */
  attendees?: ICalAttendee[]
  /** Event status (`STATUS`). */
  status?: ICalEventStatus
  /**
   * Revision number (`SEQUENCE`). Start at `0` and increase it by one every
   * time you send an update or cancellation for this uid — calendar apps
   * ignore an invite whose sequence is not higher than the one they have.
   */
  sequence?: number
  /**
   * Recurrence rule (`RRULE`) without the `RRULE:` prefix, e.g.
   * `'FREQ=WEEKLY;BYDAY=MO,WE;COUNT=10'`. `UNTIL` must match the start form:
   * `YYYYMMDD` for all-day events, `YYYYMMDDTHHMMSSZ` (UTC) for instants and
   * zoned times, `YYYYMMDDTHHMMSS` for floating times.
   */
  rrule?: string
  /** Tags (`CATEGORIES`). */
  categories?: string[]
  /** Reminders (`VALARM`). */
  alarms?: ICalAlarm[]
  /** When the event was first created (`CREATED`). */
  created?: Date
  /** When the event was last changed (`LAST-MODIFIED`). */
  lastModified?: Date
  /** When this iCalendar object was produced (`DTSTAMP`). Defaults to now. */
  stamp?: Date
}

/**
 * Input to `generate()`: calendar-level properties plus its events.
 */
export interface ICalCalendarOptions {
  /** Product identifier (`PRODID`). Defaults to the bonded provider's own. */
  prodId?: string
  /** Calendar name shown by subscribing apps (`NAME` / `X-WR-CALNAME`). */
  name?: string
  /** Calendar description (`DESCRIPTION` / `X-WR-CALDESC`). */
  description?: string
  /**
   * Default IANA time zone (`X-WR-TIMEZONE`) for events without their own
   * `timezone`.
   */
  timezone?: string
  /** iTIP method (`METHOD`). Omit it for a plain feed or file download. */
  method?: ICalMethod
  /**
   * How often subscribers should re-fetch the feed, in minutes
   * (`REFRESH-INTERVAL` / `X-PUBLISHED-TTL`).
   */
  refreshIntervalMinutes?: number
  /** The events. Each needs a unique `uid`. */
  events: ICalEvent[]
}

/**
 * Result of `parse()`.
 */
export interface ICalParsedCalendar {
  /** Product identifier of the app that produced the file (`PRODID`). */
  prodId?: string
  /** Calendar name (`NAME`, else `X-WR-CALNAME`). */
  name?: string
  /** iTIP method, when the file is an invitation, reply or cancellation. */
  method?: ICalMethod
  /** Every `VEVENT` that has a start, in file order. */
  events: ICalEvent[]
}

/**
 * The contract an iCalendar bond implements.
 */
export interface ICalendarProvider {
  /** Provider name, e.g. `'default'`. */
  readonly name: string

  /**
   * Serializes a calendar to an RFC 5545 `.ics` string (CRLF line endings).
   * Serve it as `text/calendar; charset=utf-8`.
   *
   * @param calendar - Calendar properties and events.
   * @returns The `.ics` text.
   * @throws {Error} When an event is invalid (missing uid, end not after start,
   *   unknown time zone, malformed rrule, an invite without organizer/attendees, …).
   */
  generate(calendar: ICalCalendarOptions): string

  /**
   * Serializes one event as an iTIP invitation (`REQUEST`, the default) or
   * cancellation (`CANCEL`), ready to attach to an email as
   * `text/calendar; method=REQUEST; charset=utf-8`.
   *
   * @param event - The meeting. Needs `organizer` and at least one attendee.
   * @param method - `'REQUEST'` (invite or update) or `'CANCEL'`.
   * @returns The `.ics` text.
   * @throws {Error} When the event is invalid or lacks organizer/attendees.
   */
  generateInvite(event: ICalEvent, method?: 'REQUEST' | 'CANCEL'): string

  /**
   * Parses `.ics` text (any app's export, a subscribed feed, an emailed invite).
   *
   * @param ics - The file contents (CRLF or LF line endings).
   * @returns The calendar properties and its events.
   * @throws {Error} When the text contains no `BEGIN:VCALENDAR`.
   */
  parse(ics: string): ICalParsedCalendar
}
