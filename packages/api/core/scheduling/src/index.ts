/**
 * Scheduling core interface for molecule.dev.
 *
 * Defines the standard interface for scheduling providers (Cal.com, …): list
 * the bookable event types, find free slots, and create, read, reschedule and
 * cancel bookings. Bond a concrete provider such as
 * `@molecule/api-scheduling-calcom` with `setProvider()`.
 *
 * @example
 * ```typescript
 * import {
 *   cancelBooking,
 *   createBooking,
 *   getAvailableSlots,
 *   getBooking,
 *   listEventTypes,
 *   rescheduleBooking,
 *   setProvider,
 * } from '@molecule/api-scheduling'
 * import { provider } from '@molecule/api-scheduling-calcom'
 *
 * // Bond a provider once at startup.
 * setProvider(provider)
 *
 * // Pick the event type by its slug, then use its id everywhere else.
 * const eventTypes = await listEventTypes()
 * const intro = eventTypes.find((eventType) => eventType.slug === 'intro-call')
 * if (!intro) throw new Error('Create the intro-call event type first')
 *
 * // Free slots for the next two days, expressed in the visitor's time zone.
 * const slots = await getAvailableSlots({
 *   eventTypeId: intro.id,
 *   start: '2026-12-20',
 *   end: '2026-12-21',
 *   timeZone: 'Europe/Rome',
 * })
 *
 * // Book the slot the visitor picked: pass its `start` back unchanged.
 * const booking = await createBooking({
 *   eventTypeId: intro.id,
 *   start: slots[0].start,
 *   attendee: { name: 'Ada Lovelace', email: 'ada@example.com', timeZone: 'Europe/Rome' },
 *   metadata: { orderId: 'ord_123' },
 * })
 * // Store booking.uid with your record — every later call takes it.
 *
 * // A reschedule returns a NEW booking with a NEW uid: store it.
 * const moved = await rescheduleBooking(booking.uid, {
 *   start: '2026-12-21T09:00:00Z',
 *   reason: 'Conflict at work',
 * })
 *
 * // A missing booking is null, not an error.
 * const current = await getBooking(moved.uid)
 * if (current?.status === 'accepted') await cancelBooking(moved.uid, 'No longer needed')
 * ```
 * @remarks
 * - **SERVER-ONLY.** Providers authenticate with a secret API key; call them
 *   from your API, never from client code. Before acting on a booking uid a
 *   client sent, check it belongs to that user (store the uid with your own
 *   record) — a uid alone is not proof of ownership.
 * - **Ids and uids are the provider's strings.** `eventTypeId` is an `id`
 *   from `listEventTypes()` (never the slug — find the event type by slug,
 *   then use its id). Every booking operation takes the booking's `uid`, not
 *   its `id`.
 * - **Times are ISO 8601 with an explicit offset or `Z`.** Pass a slot's
 *   `start` from `getAvailableSlots()` back to `createBooking()` unchanged.
 *   A bare local time such as `'2026-12-20T10:00:00'` is ambiguous and is
 *   rejected, never guessed. `getAvailableSlots()` also takes plain dates
 *   (`'2026-12-20'`) for a whole-day range — a date `end` includes that whole
 *   day; `timeZone` is the zone the returned slot times are expressed in.
 * - **Slots are a snapshot.** Someone else can book a slot between listing
 *   and booking; `createBooking()` then throws. Re-fetch the slots and let the
 *   visitor pick again.
 * - **`rescheduleBooking()` creates a NEW booking with a NEW uid** and the
 *   old uid reads as `status: 'rescheduled'` afterwards. Replace the stored
 *   uid with the returned one.
 * - **Status:** `'pending'` means the host must still confirm (event types
 *   that require confirmation) — do not treat it as confirmed. Only
 *   `'accepted'` is a confirmed meeting.
 * - **Not found is `null`, failure throws.** `getBooking()` resolves `null`
 *   for an unknown uid. `cancelBooking()` resolves once the booking is
 *   cancelled — also when it already was, so a retried cancel is safe.
 *   Everything throws when the service gives no usable answer (not
 *   configured, unreachable, rate limited, slot taken, a booking that can no
 *   longer move). Invalid input throws a `TypeError` before any request.
 * - **Metadata is yours** (e.g. an order id) and comes back as the provider
 *   stores it; providers may store values as strings and limit key counts
 *   and lengths.
 *
 * @module
 */

export * from './browser-guard.js'
export * from './provider.js'
export * from './types.js'
