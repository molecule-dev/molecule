/**
 * OneSignal push notification provider for molecule.dev.
 *
 * Sends `@molecule/api-push-notifications` payloads through OneSignal's REST API
 * (`POST /notifications`) with the runtime's global `fetch` — zero OneSignal SDK
 * dependency. It is a `NativePushProvider`: bond it with `setNativeProvider()`.
 *
 * Who receives a notification is one of three things, never a mix:
 * - **External IDs** (recommended) — your own user IDs, once the client called
 *   `OneSignal.login(userId)`: `provider.sendToTarget({ externalIds: [userId] }, payload)`
 *   reaches every device of that user, with no device table.
 * - **OneSignal subscription IDs** — the UUID the client SDK reports as
 *   `OneSignal.User.PushSubscription.id`. Store it as the device's `registrationId`;
 *   `sendToDevices()`, `provider.send()` and `provider.sendMany()` recognize a UUID and send
 *   it as a subscription ID, for Android, iOS and browsers alike.
 * - **Raw device tokens** — any stored string that is NOT a UUID is sent as a raw token:
 *   an Android FCM registration token on the default provider, an APNs device token on
 *   `createProvider({ platform: 'apn' })`.
 *
 * A send that reaches nobody REJECTS with `OneSignalNotSubscribedError`
 * (`statusCode: 410`), even though OneSignal answers HTTP 200 for it. Check
 * `error.statusCode` for `404`/`410` and delete that device row, exactly as for Web Push.
 *
 * @example
 * ```typescript
 * import {
 *   type DevicePushTarget,
 *   sendToDevices,
 *   setNativeProvider,
 * } from '@molecule/api-push-notifications'
 * import { createProvider, provider } from '@molecule/api-push-notifications-onesignal'
 *
 * // Bond once at startup. Stored OneSignal subscription IDs work through either one;
 * // the platform only decides how a RAW device token is sent.
 * setNativeProvider('fcm', provider)
 * setNativeProvider('apn', createProvider({ platform: 'apn' }))
 *
 * // Notify one user on all their devices, by the ID the client gave OneSignal.login().
 * const sent = await provider.sendToTarget(
 *   { externalIds: ['user-123'] },
 *   { title: 'Order shipped', options: { body: 'Your order is on its way.' } },
 *   { ttl: 3600, urgency: 'high' },
 * )
 * console.log(sent.notificationId)
 *
 * // Or fan out over stored device rows, then delete the rows OneSignal reports as gone.
 * const devices: DevicePushTarget[] = [
 *   {
 *     id: 'device-1',
 *     pushPlatform: 'fcm',
 *     pushSubscription: { registrationId: 'b2f7f966-d8cc-11e4-bed1-df8f05be55ba' },
 *   },
 * ]
 * const results = await sendToDevices(devices, { title: 'New message' })
 * for (const entry of results) {
 *   const status = (entry.error as { statusCode?: number } | undefined)?.statusCode
 *   if (status === 404 || status === 410) console.log('delete device row', entry.target.id)
 * }
 * ```
 *
 * @remarks
 * - **Configuration is lazy and env-driven.** `ONESIGNAL_APP_ID`, `ONESIGNAL_API_KEY` and
 *   the optional `ONESIGNAL_BASE_URL` are read on EACH send, never at import time, so a
 *   secret resolved into `process.env` after import is honored. A missing App ID or key
 *   throws a tagged config-missing error (503 / `config.notConfigured`) naming the
 *   variable, before any request. `createProvider({ appId, apiKey })` overrides the
 *   environment for a second OneSignal app.
 * - **Use the App API key** (starts with `os_v2_app_`, shown once in Settings → Keys &
 *   IDs), not the Organization API key. It is sent as `Authorization: Key <key>`; OneSignal
 *   answers 403 (an `OneSignalApiError`) when the key cannot send for this app.
 * - **HTTP 200 does not mean delivered.** OneSignal answers 200 with an empty `id` and
 *   `errors: ["All included players are not subscribed"]` when no recipient is subscribed.
 *   This bond turns that into a rejected send (`OneSignalNotSubscribedError`,
 *   `statusCode: 410`) so a dead device can never look like a success. With external IDs
 *   the same error means the user has no subscribed push device; catch it there.
 * - **`sendMany()` batches**: one request per 20,000 subscription IDs and one per 2,000 raw
 *   tokens, so each batch is ONE notification in the OneSignal dashboard. Subscription IDs
 *   OneSignal lists as unsubscribed come back as per-token `error`s with `statusCode: 410`.
 *   An ID that no longer exists in the app is only reported when the whole request reached
 *   nobody; `sendToDevices()` and `send()` make one request per device and always report it.
 *   `sendToTarget()` is always exactly one request, so keep it within those limits.
 * - **Raw tokens are OneSignal's "not recommended" path**: a token it does not know is
 *   registered as a new subscription, and iOS tokens must be production APNs tokens. This
 *   bond reads per-recipient results for subscription IDs only, so a dead raw token shows
 *   up only when its request reached nobody. Bond `createProvider({ platform: 'apn' })` for
 *   `'apn'`; the default provider would send an APNs token as an Android one.
 * - **A browser `PushSubscription` (`endpoint` + `keys`) cannot be sent through OneSignal**:
 *   its Web SDK owns the browser subscription and the VAPID keys. Target the user's
 *   external ID, or store the browser's OneSignal subscription ID as a device row with
 *   `pushPlatform: 'fcm'` and `pushSubscription: { registrationId }`. Do not store it as
 *   `'web'`: the core routes `'web'` rows to the Web Push provider, which needs
 *   `endpoint` + `keys`.
 * - **OneSignal requires message text.** A payload with only a `title` is sent with the
 *   title as the message; `options.silent` sends a background notification
 *   (`content_available`) that shows nothing. See `buildOneSignalNotification` for the
 *   full field mapping.
 * - **API errors surface as `OneSignalApiError`** carrying `status`, `code`, `body` and,
 *   on a 429 or 503, `retryAfter` seconds. They are deliberately NOT tagged with
 *   `statusCode` / `errorKey`, so the API middleware returns its generic 500 instead of
 *   echoing OneSignal's status. The bond does not retry and sets no `idempotency_key`.
 *
 * @module
 */

export * from './browser-guard.js'
export * from './errors.js'
export * from './notification.js'
export * from './provider.js'
export * from './secrets.js'
export * from './transport.js'
export * from './types.js'
