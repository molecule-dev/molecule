/**
 * Apple Push Notification service (APNs HTTP/2) native push provider for molecule.dev.
 *
 * Delivers native iOS and iPadOS push notifications directly over Apple's HTTP/2 Provider
 * API with token-based (`.p8` auth key, ES256 JWT) authentication, using only Node's
 * built-in `node:crypto` and `node:http2` (zero Apple or third-party SDK dependency).
 *
 * @example
 * ```typescript
 * import { sendToDevices, setNativeProvider } from '@molecule/api-push-notifications'
 * import { provider as apnsProvider } from '@molecule/api-push-notifications-apns'
 *
 * // APNS_KEY_ID, APNS_TEAM_ID, APNS_PRIVATE_KEY and APNS_BUNDLE_ID are read on every send.
 * setNativeProvider('apn', apnsProvider)
 *
 * // Rows from @molecule/api-resource-device's getWithPushSubscription(userId) work as-is.
 * const devices = [
 *   { id: 'device-1', pushPlatform: 'apn', pushSubscription: { registrationId: '<hex device token>' } },
 * ]
 * const results = await sendToDevices(
 *   devices,
 *   { title: 'New message', options: { body: 'You have 1 unread email', badge: '1' } },
 *   { urgency: 'high', ttl: 3600, topic: 'inbox' },
 * )
 *
 * // A dead token REJECTS into r.error with statusCode 410 — prune that device row.
 * const deadDeviceIds = results
 *   .filter((r) => {
 *     const status = (r.error as { statusCode?: number } | undefined)?.statusCode
 *     return status === 404 || status === 410
 *   })
 *   .map((r) => r.target.id)
 * console.log('prune', deadDeviceIds)
 * ```
 *
 * @remarks
 * Secrets are read from the environment on every send (never at import time):
 * `APNS_KEY_ID`, `APNS_TEAM_ID`, `APNS_PRIVATE_KEY` (PEM text of `AuthKey_<KeyID>.p8`,
 * literal `\n` escapes allowed, or the file base64-encoded) and `APNS_BUNDLE_ID` (sent as
 * `apns-topic`). A missing one throws a `config.notConfigured` (503) error naming it. Call
 * `provider.configure({ … })` to pass any of them explicitly instead.
 *
 * Endpoint: production `https://api.push.apple.com` by default; `APNS_SANDBOX=true` selects
 * `https://api.sandbox.push.apple.com` and `APNS_BASE_URL` overrides both. Device tokens from
 * a development build run from Xcode only work against the sandbox; TestFlight and App Store
 * tokens only work against production.
 *
 * Dead tokens: HTTP 410, or HTTP 400 with reason `BadDeviceToken`, `Unregistered` or
 * `DeviceTokenNotForTopic`, throw an {@link ApnsPushError} with `statusCode: 410`, so the same
 * `404`/`410` check used for Web Push and FCM prunes them. A wrong `APNS_SANDBOX` or
 * `APNS_BUNDLE_ID` makes EVERY token fail that way — confirm one known-good device delivers
 * before pruning in bulk. Other failures carry `status` / `code` (Apple's `reason`) / `body`
 * but no `statusCode`, so API middleware answers 500 instead of echoing Apple's status.
 *
 * The ES256 provider JWT is cached for 50 minutes (Apple rejects tokens older than 60 and
 * throttles refreshes more often than every 20) and dropped on `403 ExpiredProviderToken`.
 * One HTTP/2 session per endpoint is reused for every send; call `provider.close()` on
 * graceful shutdown. Node's global `fetch` speaks HTTP/1.1, which Apple refuses, so a custom
 * `fetch` passed to `configure()` must negotiate HTTP/2 for real traffic.
 *
 * Payload mapping: `silent` sends a background push (`content-available: 1`, priority 5,
 * no alert); otherwise `title`/`body` become `aps.alert` with the default sound, a numeric
 * `badge` sets the badge, `tag` becomes `thread-id`, `image` sets `mutable-content: 1` plus a
 * top-level `image` key for your Notification Service Extension, and `data` keys are sent as
 * top-level custom keys. `icon`, `actions` and `requireInteraction` have no APNs equivalent
 * and are ignored. Apple caps the payload at 4 KB (`413 PayloadTooLarge`).
 *
 * @module
 */

export * from './browser-guard.js'
export * from './provider.js'
export * from './secrets.js'
export * from './transport.js'
export * from './types.js'
