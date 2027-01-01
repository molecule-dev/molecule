/**
 * Push notification provider interface for molecule.dev.
 *
 * Provides an abstract push notification interface that can be backed by any
 * push notification library. Use `setProvider` to bond a concrete implementation
 * such as `@molecule/api-push-notifications-web-push`, and `setNativeProvider`
 * for mobile platforms (`'fcm'` / `'apn'`).
 *
 * @remarks
 * ### Behavioral Guarantees
 *
 * - **Distinguish APNs credentials vs FCM registration tokens:** bond native providers
 *   by platform (`setNativeProvider('fcm', fcm)` for Android, `setNativeProvider('apn', ...)`
 *   for iOS) alongside the Web Push singleton (`setProvider(webPush)`), and fan out via
 *   `sendToDevices()`. Routing `'apn'` through FCM works ONLY when iOS registers via
 *   Firebase Messaging and stores an FCM registration token (raw APNs tokens fail FCM
 *   with `INVALID_ARGUMENT`).
 * - **Prune expired subscriptions independently of authenticated devices:** gone endpoints
 *   and tokens surface as failed entries in `sendMany()` / `sendToDevices()` carrying
 *   `error.statusCode` `404` or `410` (FCM `UNREGISTERED` normalizes to `410`), never in
 *   `result`. Clear ONLY push subscription fields (`pushSubscription: null`,
 *   `hasPushSubscription: false`) on the `devices` row; NEVER delete the `devices` row
 *   itself because that row backs the user's active login session.
 * - **VAPID keys and server-side recipient scoping:** generate VAPID keys once with
 *   `generateVapidKeys()`, call `configure()` at startup, serve only `await fetchPublicKey()`
 *   to browsers, and resolve recipient devices server-side (never from a request body).
 *
 * @example
 * ```ts
 * import { configure, fetchPublicKey, sendToDevices } from '@molecule/api-push-notifications'
 *
 * configure({ email: 'ops@app.com', publicKey: VAPID_PUBLIC, privateKey: VAPID_PRIVATE })
 *
 * const publicKey = await fetchPublicKey()
 * const results = await sendToDevices(userDevices, { title: 'Hi', options: { body: 'Update' } })
 * for (const entry of results) {
 *   const code = (entry.error as { statusCode?: number } | undefined)?.statusCode
 *   if ((code === 404 || code === 410) && entry.target.id) {
 *     await clearDevicePushSubscription(entry.target.id) // never delete the auth device row
 *   }
 * }
 * ```
 *
 * @e2e
 * Integration checklist (drive the real UI against the live preview with no mocks, adapt
 * each item to this app's actual screens/flows, and check every box off one by one;
 * a box you cannot check is an integration bug to fix, not a skip):
 * - [ ] Activating the enable-notifications control requests permission and persists the
 *   subscription on the caller's device row (still enabled after reload).
 * - [ ] A notifiable event delivers a readable push (captured via `read_activity` filter
 *   type `'push'` in sandboxes) with deep-link handling on click when supported.
 * - [ ] Denying permission stays truthful and usable; disabling clears only push fields
 *   without signing the device out and stops further deliveries.
 *
 * @module
 */

export * from './browser-guard.js'
export * from './provider.js'
export * from './types.js'
