/**
 * Cal.com scheduling provider for molecule.dev.
 *
 * @see https://cal.com/docs/api-reference/v2/introduction
 *
 * @example
 * ```typescript
 * import { createBooking, getAvailableSlots, listEventTypes, setProvider } from '@molecule/api-scheduling'
 * import { provider, verifyWebhookSignature } from '@molecule/api-scheduling-calcom'
 *
 * // Bond Cal.com once at startup (reads CALCOM_API_KEY on each call).
 * setProvider(provider)
 *
 * // Find the event type by slug, then use its id.
 * const intro = (await listEventTypes()).find((eventType) => eventType.slug === 'intro-call')
 * if (!intro) throw new Error('Create the intro-call event type in Cal.com first')
 *
 * const slots = await getAvailableSlots({
 *   eventTypeId: intro.id,
 *   start: '2026-12-20',
 *   end: '2026-12-21',
 *   timeZone: 'Europe/Rome',
 * })
 *
 * // Book the visitor's pick; store booking.uid with your own record.
 * const booking = await createBooking({
 *   eventTypeId: intro.id,
 *   start: slots[0].start,
 *   attendee: { name: 'Ada Lovelace', email: 'ada@example.com', timeZone: 'Europe/Rome' },
 *   location: 'cal-video',
 *   metadata: { orderId: 'ord_123' },
 * })
 *
 * // Webhook route: verify against the RAW body before trusting it.
 * // app.post('/webhooks/calcom', express.raw({ type: 'application/json' }), (req, res) => {
 * const rawBody = '{"triggerEvent":"BOOKING_CREATED","payload":{"uid":"bk_7Yt2s9QfZx"}}'
 * const valid = verifyWebhookSignature(rawBody, 'value of req.headers["x-cal-signature-256"]')
 * if (!valid) {
 *   // res.status(401).end(); return
 * }
 * // const event = JSON.parse(rawBody) — handle it idempotently (no replay protection).
 * ```
 * @remarks
 * - **Zero dependencies — talks to Cal.com API v2 with the runtime's global
 *   `fetch`** (`https://api.cal.com/v2`, 15 s timeout, `redirect: 'error'`
 *   so the API key is never replayed to another host), and verifies webhooks
 *   with `node:crypto`.
 * - **Configuration is lazy and env-driven**: `CALCOM_API_KEY` and the
 *   optional `CALCOM_BASE_URL` are read on EACH call — never at import time.
 *   A missing key throws a tagged config-missing error (clean 503 /
 *   `config.notConfigured`) naming `CALCOM_API_KEY`. `CALCOM_BASE_URL`
 *   replaces the whole `https://api.cal.com/v2` prefix, so a self-hosted
 *   instance's value must end in its `/v2` path. The key acts as its owner:
 *   `listEventTypes()` lists THAT account's event types, hidden ones included.
 * - **Each endpoint family pins its own `cal-api-version`**
 *   (`CALCOM_API_VERSIONS`): bookings `2024-08-13`, slots `2024-09-04`,
 *   event types `2026-06-12`. A version an endpoint does not know silently
 *   falls back to its oldest response shape, so never send one header for all.
 * - **Inputs are checked before any request** and a bad one throws a
 *   `TypeError` naming the field: `eventTypeId` must be a numeric id (`42` or
 *   `'42'`, never a slug); times need an offset or `Z` and are sent as UTC
 *   (`getAvailableSlots()` also takes plain `YYYY-MM-DD` dates for whole
 *   days); time zones must be IANA names; emails need an `@`.
 * - **`location`** is one of the event type's locations: an organizer kind
 *   (`'address'`, `'link'`, `'phone'`, `'organizersDefaultApp'`) books the
 *   location the organizer set, a conferencing slug (`'cal-video'`,
 *   `'google-meet'`, `'zoom'`, … — `CALCOM_LOCATION_INTEGRATIONS`) books that
 *   app, and any other text is sent as the attendee's own location
 *   (`attendeeDefined`), which the event type must offer. Leave it out to use
 *   the event type's default.
 * - **Metadata is stored as strings**: strings pass through, numbers and
 *   booleans become text, `null` / `undefined` are dropped, anything else
 *   throws. Cal.com's limits (50 keys, 40-character keys, 500-character
 *   values) are enforced before sending, and values read back are strings.
 * - **Status mapping**: Cal.com's `accepted`, `pending`, `cancelled` and
 *   `rejected` map one to one; a booking that was moved (it carries
 *   `rescheduledToUid`) is `'rescheduled'`; a live instant meeting
 *   (`awaiting_host`) is `'accepted'`; any status Cal.com adds later is
 *   `'pending'`, never `'accepted'`.
 * - **Recurring event types** return every occurrence; `createBooking()` and
 *   `getBooking()` return the EARLIEST one. `meetingUrl` is the booking's
 *   video link when Cal.com reports an http(s) one.
 * - **`getBooking()` resolves `null` on Cal.com's 404.**
 *   `rescheduleBooking()` returns the NEW booking (new uid); Cal.com refuses
 *   to move a cancelled, rejected or live instant booking. `cancelBooking()`
 *   resolves when the booking ends up cancelled: if Cal.com refuses with a
 *   400/409/410, the booking is read back and an already-cancelled one counts
 *   as done (an old uid that was RESCHEDULED does not — its meeting moved to a
 *   new uid, and the refusal is thrown).
 * - **Failures throw `CalcomApiError`** — non-2xx, network failure, timeout,
 *   or an unreadable body — carrying `status`, Cal.com's error `code`
 *   (`BadRequestException`, `NotFoundException`, …) and `operation`, after
 *   reporting the class through `trackBondFailure`. A rate limit is status
 *   429: back off and retry. It is deliberately NOT tagged with `statusCode` /
 *   `errorKey`, so the API middleware returns its generic 500. Nothing is
 *   retried automatically.
 * - **`verifyWebhookSignature(rawBody, signatureHeader, secret?)`** checks
 *   `X-Cal-Signature-256`: the hex HMAC-SHA256 of the raw body with
 *   `CALCOM_WEBHOOK_SECRET` (or `secret`), compared with `timingSafeEqual`. It
 *   returns `false` for any bad request (`no-secret-provided` included) and
 *   throws only for server mistakes (no secret, a parsed body). The signature
 *   has no timestamp, so dedupe events yourself.
 *
 * @module
 */

export * from './browser-guard.js'
export type { CalcomRequest, CalcomResponse } from './client.js'
export {
  CALCOM_API_VERSIONS,
  CALCOM_DEFAULT_BASE_URL,
  CALCOM_TIMEOUT_MS,
  CalcomApiError,
  calcomRequest,
} from './client.js'
export * from './provider.js'
export * from './secrets.js'
export type { CalcomBookingLocation } from './validate.js'
export {
  CALCOM_LOCATION_INTEGRATIONS,
  CALCOM_METADATA_LIMITS,
  CALCOM_ORGANIZER_LOCATION_TYPES,
} from './validate.js'
export * from './webhook.js'
