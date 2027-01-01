/**
 * Booking/reservation resource for molecule.dev.
 *
 * Provides availability checking, booking creation, atomic lifecycle management
 * (confirm, cancel, complete), rescheduling, resource-scoped queries, and
 * pluggable requester/approver authorization via {@link registerBookingAuthorizer}.
 *
 * @module
 * @example
 * ```typescript
 * import { routes, requestHandlerMap } from '@molecule/api-resource-booking'
 *
 * // Wired by mlcl inject (all routes require authenticate):
 * // GET    /bookings/availability/:resourceType/:resourceId?date=YYYY-MM-DD[&duration=60]
 * // POST   /bookings                       (create, starts 'pending', 409 on overlap)
 * // GET    /bookings                       (caller's own bookings)
 * // GET    /bookings/:id
 * // POST   /bookings/:id/cancel | /confirm | /complete
 * // PUT    /bookings/:id/reschedule
 * ```
 *
 * @example
 * ```typescript
 * import { registerBookingAuthorizer } from '@molecule/api-resource-booking'
 *
 * registerBookingAuthorizer('tool', async ({ action, userId, resourceId, booking }) => {
 *   const tool = await findTool(resourceId)
 *   if (!tool) return 'not_found'
 *   if (action === 'book') return tool.ownerId === userId ? 'deny' : 'allow'
 *   if (action === 'confirm' || action === 'complete') return tool.ownerId === userId
 *   return booking?.userId === userId || tool.ownerId === userId
 * })
 * ```
 *
 * @remarks
 * ### Behavioral Guarantees
 *
 * - **Actor & polymorphic target:** All routes require an authenticated session
 *   (`res.locals.session.userId`, returning `401` when absent; callers never supply `userId`
 *   in the request body). Targets `(resourceType, resourceId)` are polymorphic with no
 *   database FK; `GET /bookings` lists only the caller's own bookings.
 * - **Default owner-only policy vs `registerBookingAuthorizer`:** When no authorizer is
 *   registered for `resourceType` (or `'*'`), any authenticated user may `book`, and `read`,
 *   `confirm`, `complete`, `cancel`, and `reschedule` enforce `booking.userId === userId`
 *   (`403` otherwise). Register `registerBookingAuthorizer(resourceType, fn)` returning
 *   `'allow' | 'deny' | 'not_found' | boolean` to validate target existence (`'not_found'`
 *   returns `404`), block self-requests (`'deny'` returns `403`), or separate requester
 *   actions (`book`/`cancel`/`reschedule`) from target-owner approver actions
 *   (`confirm`/`complete`/`cancel`).
 * - **Allowed `STATUS_TRANSITIONS`:** Creation always starts `pending`. Allowed transitions
 *   are `pending -> confirmed | cancelled` and `confirmed -> completed | cancelled | no-show`.
 *   Terminal states (`completed`, `cancelled`, `no-show`) reject all further transitions and
 *   reschedules with `409`.
 * - **Atomic `409` conflict policy:** `book` and `reschedule` serialize overlapping
 *   reservation writes per `(resourceType, resourceId)` inside a transaction when available
 *   with post-write overlap verification, rejecting overlapping active (non-cancelled)
 *   bookings with `409`; `checkAvailability` (`?date=YYYY-MM-DD`, `400` without it) is a
 *   display aid only. `confirm`, `complete`, `cancel`, and `reschedule` run conditional
 *   `updateMany` matching the authorized row snapshot (`id`, `status`, `updatedAt`, plus
 *   `startTime`/`endTime` on `reschedule`, `confirm`, and `complete`) and return `409` when
 *   a competing concurrent transition or reschedule already updated the row.
 * - **Setup migration:** `src/__setup__/bookings.sql` ships with this package and must exist
 *   in the target database before use (scaffolded apps apply it automatically).
 *
 * @e2e
 * Integration checklist: drive the real UI (live preview, no mocks), adapt
 * each item to this app's actual screens/flows, and check every box off one
 * by one. A box you can't check is a booking bug to fix, not a skip:
 * - [ ] Booking an AVAILABLE slot succeeds (starts 'pending') and then appears
 *   in the user's own booking list (GET /bookings) at the exact start time you
 *   picked (not shifted, not missing).
 * - [ ] The status lifecycle advances in the UI: pending -> confirm ->
 *   confirmed, confirmed -> complete -> completed; cancel works from pending or
 *   confirmed and shows the booking as cancelled. A terminal booking (completed,
 *   cancelled, or no-show) rejects any further confirm/complete/cancel/
 *   reschedule with a visible 409 error: STATUS_TRANSITIONS is enforced, not
 *   just the happy path.
 * - [ ] DOUBLE-BOOKING is prevented (the core reservation invariant). Book a
 *   slot, then try to book the SAME resourceType + resourceId for an overlapping
 *   time: the second attempt is rejected ('not available', 409), never silently
 *   overlapped, and availability now shows that slot as taken. Cancelling the
 *   first booking frees the slot: a cancelled booking must no longer block it.
 * - [ ] Rescheduling a pending/confirmed booking moves it to the new time AND
 *   frees the old slot (the old time reads available again); rescheduling ONTO a
 *   time another active booking already holds is rejected (409), not overlapped.
 * - [ ] A past / no-show booking is handled sanely: a completed or no-show
 *   booking is terminal (cannot be re-confirmed or rescheduled), and any
 *   past/no-show UI the app adds acts only on authorized bookings.
 * - [ ] TIMEZONE is correct: a slot booked for a given local time shows back at
 *   that SAME local time in the list and detail (a booking made for 2pm local
 *   must not display as 9am or the next day; the stored instant must round-trip).
 * - [ ] AUTHORIZATION: by default a user sees and acts on ONLY their own
 *   bookings (GET /bookings is scoped to the session user; loading, cancelling,
 *   rescheduling, confirming, or completing another user's booking id returns
 *   403). When using requester/approver roles via registerBookingAuthorizer,
 *   verify requester, target-owner approver, and outsider permissions separately,
 *   and ensure callers cannot spoof userId or bypass overlap checks.
 */

export * from './authorizers/index.js'
export * from './browser-guard.js'
export * from './handlers/index.js'
export * from './i18n.js'
export * from './requestHandlerMap.js'
export * from './routes.js'
export * from './types.js'
export * from './utilities.js'
