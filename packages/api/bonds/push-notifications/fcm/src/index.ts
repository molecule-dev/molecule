/**
 * Firebase Cloud Messaging (FCM HTTP v1) native push provider for molecule.dev.
 *
 * Delivers native Android and FCM-backed iOS push notifications directly over
 * Google's FCM HTTP v1 REST API using Node's built-in `crypto` and `fetch`
 * (zero Firebase Admin SDK dependency).
 *
 * @example
 * ```typescript
 * import { setNativeProvider, sendToDevices } from '@molecule/api-push-notifications'
 * import { provider as fcmProvider } from '@molecule/api-push-notifications-fcm'
 *
 * // Bond for Android (and optionally for iOS when Firebase delivers to APNs)
 * setNativeProvider('fcm', fcmProvider)
 *
 * // Fan out across mixed Web + Android + iOS device rows from @molecule/api-resource-device
 * const results = await sendToDevices(devices, {
 *   title: 'New message',
 *   options: { body: 'You have 1 unread email' },
 * })
 * ```
 *
 * @remarks
 * Credentials are read lazily on first send from `FCM_SERVICE_ACCOUNT_JSON` (full
 * Firebase service account JSON string) OR from `FCM_PROJECT_ID` +
 * `FCM_CLIENT_EMAIL` + `FCM_PRIVATE_KEY` (literal `\n` escapes are unescaped
 * automatically). Call `configure()` to supply credentials explicitly.
 *
 * OAuth2 access tokens are cached with a 60-second safety skew and concurrent
 * refreshes are coalesced across parallel `sendMany()` calls.
 *
 * Dead/unregistered device tokens (`UNREGISTERED` / HTTP 404) throw an
 * {@link FcmPushError} with `statusCode: 410` so callers prune stale mobile
 * tokens with the exact same `404`/`410` check used for Web Push.
 *
 * @module
 */

export * from './browser-guard.js'
export * from './provider.js'
export * from './secrets.js'
export * from './types.js'
