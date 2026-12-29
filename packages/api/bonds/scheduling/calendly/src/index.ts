/**
 * Calendly scheduling provider for molecule.dev.
 *
 * @see https://developer.calendly.com/api-docs/overview/api/reference
 *
 * @example
 * ```typescript
 * import { createBooking, getAvailableSlots, listEventTypes, setProvider } from '@molecule/api-scheduling'
 * import { provider } from '@molecule/api-scheduling-calendly'
 *
 * setProvider(provider) // reads CALENDLY_ACCESS_TOKEN on each call
 *
 * const intro = (await listEventTypes()).find((t) => t.slug === 'intro-call')
 * if (!intro) throw new Error('Missing intro-call event type')
 *
 * const slots = await getAvailableSlots({
 *   eventTypeId: intro.id,
 *   start: '2026-12-20',
 *   end: '2026-12-21',
 *   timeZone: 'Europe/Rome',
 * })
 * const booking = await createBooking({
 *   eventTypeId: intro.id,
 *   start: slots[0].start,
 *   attendee: { name: 'Ada Lovelace', email: 'ada@example.com', timeZone: 'Europe/Rome' },
 * })
 * console.log(booking.uid)
 * ```
 *
 * @example
 * ```typescript
 * // Reschedule links, cancellation, scheduling links, and webhook verification:
 * import { cancelBooking, createBooking, getAvailableSlots, listEventTypes, setProvider } from '@molecule/api-scheduling'
 * import {
 *   createSchedulingLink,
 *   getInviteeLinks,
 *   provider,
 *   verifyWebhookSignature,
 * } from '@molecule/api-scheduling-calendly'
 *
 * // Bond Calendly once at startup (reads CALENDLY_ACCESS_TOKEN on each call).
 * setProvider(provider)
 *
 * // Find the event type by slug, then use its id.
 * const intro = (await listEventTypes()).find((eventType) => eventType.slug === 'intro-call')
 * if (!intro) throw new Error('Create the intro-call event type in Calendly first')
 *
 * // Free start times for two days, expressed in the visitor's time zone.
 * const slots = await getAvailableSlots({
 *   eventTypeId: intro.id,
 *   start: '2026-12-20',
 *   end: '2026-12-21',
 *   timeZone: 'Europe/Rome',
 * })
 *
 * // Book the visitor's pick (paid Calendly plans); store booking.uid with your own record.
 * const booking = await createBooking({
 *   eventTypeId: intro.id,
 *   start: slots[0].start,
 *   attendee: { name: 'Ada Lovelace', email: 'ada@example.com', timeZone: 'Europe/Rome' },
 *   location: 'zoom_conference',
 *   metadata: { utm_source: 'pricing-page' },
 * })
 *
 * // Moving a booking: Calendly's API cannot — link the invitee to their own reschedule page.
 * const [links] = (await getInviteeLinks(booking.uid)) ?? []
 * const rescheduleHref = links?.rescheduleUrl // render as the "Reschedule" button's href
 *
 * await cancelBooking(booking.uid, 'No longer needed')
 *
 * // Any plan: a single-use link the visitor books on Calendly's own page.
 * const { bookingUrl } = await createSchedulingLink(intro.id)
 *
 * // Webhook route: verify against the RAW body before trusting it.
 * // app.post('/webhooks/calendly', express.raw({ type: 'application/json' }), (req, res) => {
 * const rawBody = '{"event":"invitee.created","payload":{"uri":"https://api.calendly.com/scheduled_events/BBBB/invitees/CCCC"}}'
 * const valid = verifyWebhookSignature(rawBody, 'value of req.headers["calendly-webhook-signature"]')
 * if (!valid) {
 *   // res.status(401).end(); return
 * }
 * // const event = JSON.parse(rawBody) — dedupe on payload.uri + event (deliveries repeat).
 * ```
 * @remarks
 * - **Zero dependencies — talks to Calendly API v2 with the runtime's global
 *   `fetch`** (`https://api.calendly.com`, 15 s timeout, `redirect: 'error'`
 *   so the token is never replayed to another host), and verifies webhooks
 *   with `node:crypto`.
 * - **Configuration is lazy and env-driven**: `CALENDLY_ACCESS_TOKEN` (a
 *   personal access token or OAuth access token with the `users:read`,
 *   `event_types:read`, `scheduled_events:read`, `scheduled_events:write` and
 *   `scheduling_links:write` scopes) and the optional `CALENDLY_USER_URI` /
 *   `CALENDLY_BASE_URL` are read on EACH call — never at import time. A
 *   missing token throws a tagged config-missing error (clean 503 /
 *   `config.notConfigured`) naming `CALENDLY_ACCESS_TOKEN`.
 *   `CALENDLY_BASE_URL` replaces `https://api.calendly.com` as the request
 *   target; resource URIs sent in bodies keep Calendly's own origin.
 * - **`listEventTypes()` lists one user's ACTIVE event types** — the user in
 *   `CALENDLY_USER_URI`, else the token owner (`GET /users/me`, looked up once
 *   per token). Turned-off event types cannot be booked and are left out;
 *   secret ones are listed with `hidden: true`. Every page is read (100 per
 *   page) by following `next_page_token` against the configured base URL.
 * - **Ids are Calendly uuids**: an event type `id` and a booking `uid` (also
 *   its `id`) are the last segment of Calendly's resource URI (upper-case,
 *   e.g. `AAAAAAAAAAAAAAAA`, so they are safe in your own URL paths). Every
 *   input also takes the full URI, so a webhook's `payload.event` can be
 *   passed to `getBooking()` as is. Numbers and lower-case slugs
 *   (`'intro-call'`) throw a `TypeError` before any request.
 * - **Inputs are checked before any request** and a bad one throws a
 *   `TypeError` naming the field: times need an offset or `Z` and are sent as
 *   UTC; time zones must be IANA names; emails need an `@`; `phoneNumber`
 *   must be international (`+14155550100`); at most 10 `guests`.
 * - **`getAvailableSlots()`** reads plain dates in `timeZone` (default UTC):
 *   a `start` date from its local midnight, an `end` date to the end of that
 *   day. Slot starts come back in `timeZone` with its offset (Calendly reports
 *   no end). A range that starts in the past is moved to now (Calendly
 *   refuses past start times) and one wholly in the past returns `[]` without
 *   a request. Calendly allows 31 days per call, so a longer range is read in
 *   31-day windows; more than 93 days throws a `TypeError`.
 * - **`createBooking()` uses Calendly's Scheduling API (`POST /invitees`)**,
 *   which needs a PAID Calendly plan (non-Enterprise plans may book 10 per
 *   minute and 100 per day; free and trial accounts 5 per day) and refuses
 *   event types that take payment. Calendly sends its usual confirmation
 *   emails and calendar invites. The new event is then read back; if that
 *   read fails, the thrown `CalendlyApiError` carries `bookingUid` — the
 *   booking exists, so do not book again. On a free plan, send a
 *   `createSchedulingLink()` URL instead.
 * - **`location`** is one of `CALENDLY_LOCATION_KINDS`: `'zoom_conference'`,
 *   `'google_conference'`, `'microsoft_teams_conference'`,
 *   `'webex_conference'`, `'gotomeeting_conference'` and `'inbound_call'` are
 *   sent as is; `'physical'` and `'custom'` book the text the organizer set on
 *   the event type (read with one extra request); `'outbound_call'` sends
 *   `attendee.phoneNumber` as the number the host calls. Any other text is
 *   the attendee's own location (`ask_invitee`), which the event type must
 *   offer. Leave it out for round-robin event types and to use the default.
 * - **Metadata is limited to Calendly's tracking fields**
 *   (`CALENDLY_TRACKING_KEYS`: `utm_campaign`, `utm_source`, `utm_medium`,
 *   `utm_content`, `utm_term`, `salesforce_uuid`); any other key throws a
 *   `TypeError` — keep your own data (an order id) in your database, keyed by
 *   `booking.uid`. Values are stored and read back as strings.
 *   `attendee.language` is accepted but not sent: Calendly emails use the
 *   event type's locale.
 * - **A booking is a Calendly scheduled event**; its attendees are the
 *   invitees still booked (all of them once cancelled), and `meetingUrl` is
 *   the conference `join_url` when Calendly reports one. Status: `active` →
 *   `'accepted'` (Calendly has no host confirmation), `canceled` →
 *   `'cancelled'`, or `'rescheduled'` when an invitee moved it; anything
 *   Calendly adds later → `'pending'`, never `'accepted'`.
 * - **`rescheduleBooking()` always throws**: Calendly's API has no way to move
 *   a booking. Link the invitee to the `rescheduleUrl` that
 *   `getInviteeLinks(uid)` returns for them (for a one-on-one event Calendly
 *   then cancels the old event, and the old uid reads `'rescheduled'`), or
 *   cancel and book again.
 * - **`getBooking()` resolves `null` on Calendly's 404.** `cancelBooking()`
 *   resolves when the booking ends up cancelled — an already-cancelled one
 *   resolves without a second request. It refuses (throws) a group event with
 *   more than one active invitee, because Calendly would cancel it for all of
 *   them; and Calendly refuses to cancel an event in the past (403).
 * - **Failures throw `CalendlyApiError`** — non-2xx, network failure, timeout,
 *   or an unreadable body — carrying `status`, Calendly's error `title`
 *   (`Invalid Argument`, `Permission Denied`, `Resource Not Found`, …) and
 *   `operation`, after reporting the class through `trackBondFailure`. A rate
 *   limit is status 429 with `retryAfterSeconds`: back off and retry. It is
 *   deliberately NOT tagged with `statusCode` / `errorKey`, so the API
 *   middleware returns its generic 500. Nothing is retried automatically.
 * - **`verifyWebhookSignature(rawBody, signatureHeader, signingKey?, options?)`**
 *   checks `Calendly-Webhook-Signature: t=<unix>,v1=<hex>` — the HMAC-SHA256
 *   of `"<t>." + rawBody` with `CALENDLY_WEBHOOK_SIGNING_KEY` (or
 *   `signingKey`), compared with `timingSafeEqual` — and refuses a timestamp
 *   more than 180 s from now (`options.toleranceSeconds`) as a replay. It
 *   returns `false` for any bad request and throws only for server mistakes
 *   (no key, a parsed body). A subscription made with a personal access token
 *   is signed only when you pass a `signing_key` when creating it. Deliveries
 *   repeat: dedupe on `payload.uri` + `event`.
 *
 * @module
 */

export * from './browser-guard.js'
export type { CalendlyRequest, CalendlyResponse } from './client.js'
export {
  CALENDLY_DEFAULT_BASE_URL,
  CALENDLY_MAX_PAGES,
  CALENDLY_PAGE_SIZE,
  CALENDLY_TIMEOUT_MS,
  CalendlyApiError,
  calendlyRequest,
} from './client.js'
export * from './links.js'
export * from './provider.js'
export * from './secrets.js'
export type { CalendlyLocationKind, CalendlyTrackingKey } from './validate.js'
export { CALENDLY_LOCATION_KINDS, CALENDLY_MAX_GUESTS, CALENDLY_TRACKING_KEYS } from './validate.js'
export * from './webhook.js'
