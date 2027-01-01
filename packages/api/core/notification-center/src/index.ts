/**
 * Notification center core interface for molecule.dev.
 *
 * Per-user, persistent IN-APP notifications (the bell-icon inbox): send,
 * paginated listing, unread counts, mark-read, owner-scoped delete, and
 * per-user notification preferences. For fire-and-forget ops/broadcast
 * channels (Slack/webhook alerts), use `@molecule/api-notifications` instead.
 *
 * @remarks
 * ### Behavioral Guarantees
 *
 * - **Database setup and owner scoping:** bond `@molecule/api-database` and migrate
 *   `notifications` and `notification_preferences` before `setProvider()`. Pass only
 *   the authenticated session `userId` to `getAll`, `markRead`, `markAllRead`, and
 *   `deleteNotification` (owner-scoped mutations return `false` when no row matches).
 * - **Persist before live push (session-specific delivery):** persist the record via
 *   `send(userId, ...)` first, then push via `@molecule/api-realtime` to the user-scoped
 *   room (`user:<userId>`) authorized by `onJoinRequest` for that session's `userId` so
 *   live updates never leak across users or drop unpersisted events.
 * - **Snapshot/live merging and unread-count deduplication:** merge `GET` snapshots with
 *   in-flight live frames (preserving newer live rows and local read transitions), cap
 *   client lists to page size, track counted read IDs so idempotent re-clicks and SSE
 *   echoes never double-decrement unread counts, and scope mark-all-read HTTP responses
 *   to the IDs covered when issued.
 * - **Reconnect and external fan-out:** on stream reconnect, refetch and merge idempotently
 *   (disclosing failed/malformed loads rather than showing an empty inbox). Drive pagination
 *   from `getAll`'s `{ items, total }`; fan out email/push separately per `getPreferences()`.
 *
 * @example
 * ```typescript
 * import { setProvider, send, getAll, markRead } from '@molecule/api-notification-center'
 * import { createProvider } from '@molecule/api-notification-center-database'
 *
 * // Startup: after the @molecule/api-database DataStore is bonded
 * setProvider(createProvider())
 *
 * // Send an in-app notification
 * const notification = await send('user-123', {
 *   type: 'system',
 *   title: 'Welcome!',
 *   body: 'Your account is ready.',
 * })
 *
 * // List unread notifications
 * const { items, total } = await getAll('user-123', { read: false })
 *
 * // Mark as read (scoped to the owner: only affects this user's row)
 * await markRead('user-123', notification.id)
 * ```
 *
 * @e2e
 * Integration checklist (drive the real UI against the live preview with no mocks, adapt
 * each item to this app's actual bell/feed and triggers, and check every box off one by one;
 * a box you cannot check is an integration bug to fix, not a skip):
 * - [ ] Triggering a notifiable event creates a persisted in-app notification in that user's
 *   bell/feed with the right type, title, body, and link/data.
 * - [ ] The unread badge (from `getUnreadCount`) increments once per unread arrival and
 *   matches the unread rows in the feed without double-counting echoes or replays.
 * - [ ] `markRead` and `markAllRead` update items and badge and persist across reload.
 * - [ ] When a live channel (SSE/WS) is wired, arrivals appear without reload and reconnect
 *   refetches and merges cleanly; failed loads disclose an error instead of "all caught up".
 * - [ ] `deleteNotification` removes the item permanently; every read/write is strictly
 *   scoped to the authenticated user's own `userId`.
 *
 * @module
 */

export * from './browser-guard.js'
export * from './notification-center.js'
export * from './provider.js'
export * from './types.js'
