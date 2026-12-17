/**
 * Type definitions for the Apple Push Notification service (APNs HTTP/2) push provider.
 *
 * @module
 */

import type { NativePushProvider } from '@molecule/api-push-notifications'

/**
 * The request this bond hands its transport: always a `POST` with string headers and a JSON body.
 */
export interface ApnsRequestInit {
  /** HTTP method — APNs only accepts `POST` on `/3/device/<token>`. */
  method: 'POST'
  /** Lower-case request headers (`authorization`, `apns-topic`, `apns-push-type`, …). */
  headers: Record<string, string>
  /** JSON-encoded APNs payload (`{ aps: { … }, …customData }`). */
  body: string
}

/**
 * A `fetch`-shaped transport. The global `fetch` (or any `vi.fn()` mock) is assignable to it,
 * so tests and proxies can swap the default HTTP/2 transport without opening sockets.
 *
 * Apple refuses HTTP/1.1, so a replacement for production traffic must negotiate HTTP/2
 * (for example undici's `fetch` with an `Agent({ allowH2: true })` dispatcher).
 */
export type ApnsFetch = (url: string, init: ApnsRequestInit) => Promise<Response>

/**
 * The default `node:http2` transport: a {@link ApnsFetch} plus a way to close its sessions.
 */
export interface ApnsHttp2Transport {
  /** Sends one request over a pooled HTTP/2 session for the URL's origin. */
  fetch: ApnsFetch
  /** Closes every open HTTP/2 session (in-flight requests finish first). */
  close(): void
}

/**
 * Options for {@link ApnsHttp2Transport}.
 */
export interface ApnsHttp2TransportOptions {
  /** Milliseconds a request may stay idle before it is cancelled (default `30_000`). */
  requestTimeoutMs?: number
}

/**
 * Configuration accepted by `createProvider()` and `provider.configure()`.
 *
 * Every field is optional: an unset field falls back to its environment variable, which is
 * read again on every send (late-resolved secrets and rotations take effect immediately).
 */
export interface ApnsConfig {
  /** 10-character APNs auth key ID (`APNS_KEY_ID`). */
  keyId?: string
  /** 10-character Apple Developer Team ID (`APNS_TEAM_ID`). */
  teamId?: string
  /** `.p8` PKCS#8 EC private key: PEM text (literal `\\n` allowed) or base64 (`APNS_PRIVATE_KEY`). */
  privateKey?: string
  /** iOS app bundle ID sent as `apns-topic` (`APNS_BUNDLE_ID`). */
  bundleId?: string
  /** Deliver through the APNs sandbox (development builds) instead of production (`APNS_SANDBOX`). */
  sandbox?: boolean
  /** APNs base URL override; wins over `sandbox` (`APNS_BASE_URL`). */
  baseUrl?: string
  /** Custom transport (tests, proxies); defaults to a pooled `node:http2` session. */
  fetch?: ApnsFetch
  /** Request idle timeout for the default HTTP/2 transport in milliseconds (default `30_000`). */
  requestTimeoutMs?: number
}

/**
 * The value of the `apns-push-type` header this bond sends.
 *
 * - `'alert'` — a visible notification (title/body/badge/sound)
 * - `'background'` — a silent `content-available` push (`payload.options.silent`)
 */
export type ApnsPushType = 'alert' | 'background'

/**
 * A fully built APNs request: the headers and JSON body for `POST /3/device/<token>`
 * (without the `authorization` header, which is added at send time).
 */
export interface ApnsRequest {
  /** APNs request headers (`apns-topic`, `apns-push-type`, optional priority/expiration/collapse-id). */
  headers: Record<string, string>
  /** The JSON payload object (`aps` dictionary plus custom data keys). */
  payload: Record<string, unknown>
}

/**
 * APNs error `reason` values that mean the device token will never accept pushes for this app
 * again. They are normalized to `statusCode: 410` so callers prune them like a gone Web Push
 * subscription.
 */
export const APNS_DEAD_TOKEN_REASONS: readonly string[] = [
  'BadDeviceToken',
  'Unregistered',
  'DeviceTokenNotForTopic',
]

/**
 * Error thrown when APNs rejects a notification (or answers with an unexpected status).
 *
 * `status` is Apple's HTTP status, `code` is Apple's `reason` (e.g. `'BadDeviceToken'`,
 * `'ExpiredProviderToken'`, `'TooManyRequests'`) and `body` is the raw response text.
 *
 * Only a dead device token (HTTP 410, or a 400 whose reason is in
 * {@link APNS_DEAD_TOKEN_REASONS}) carries `statusCode: 410`, the pruning signal shared with
 * Web Push and the FCM bond. Every other failure deliberately has NO `statusCode` / `errorKey`:
 * Apple's status describes OUR request to Apple (a 403 is a bad auth key), not the caller's
 * request to the app, so API middleware must answer with its generic 500.
 */
export class ApnsPushError extends Error {
  /** HTTP status of the APNs response. */
  readonly status: number
  /** Apple's error `reason` from the JSON body, when present. */
  readonly code: string | undefined
  /** Raw response body returned by APNs. */
  readonly body: string
  /** For `410 Unregistered`: when APNs last confirmed the token was invalid (epoch ms). */
  readonly timestamp: number | undefined
  /** `410` for a dead device token (prune it); absent for every other failure. */
  declare readonly statusCode?: 410

  /**
   * Builds a structured APNs delivery error.
   *
   * @param status - HTTP status of the APNs response.
   * @param body - Raw response body returned by APNs.
   * @param code - Apple's error `reason`, when the body carried one.
   * @param timestamp - Apple's `timestamp` (epoch ms) for `410 Unregistered`, when present.
   */
  constructor(status: number, body: string, code?: string, timestamp?: number) {
    super(
      code
        ? `APNs send failed (${status} ${code})`
        : `APNs send failed with status ${status}${body.trim() ? `: ${body.trim().slice(0, 200)}` : ''}`,
    )
    this.name = 'ApnsPushError'
    this.status = status
    this.code = code
    this.body = body
    this.timestamp = timestamp
    if (status === 410 || (code !== undefined && APNS_DEAD_TOKEN_REASONS.includes(code))) {
      this.statusCode = 410
    }
  }
}

/**
 * Extended `NativePushProvider` interface implemented by `@molecule/api-push-notifications-apns`.
 */
export interface ApnsPushNotificationProvider extends NativePushProvider {
  /** Primary native platform served by this provider (always `'apn'`). */
  readonly platform: 'apn'
  /** Sets explicit APNs configuration; unset fields keep falling back to env vars. */
  configure(config?: ApnsConfig): void
  /** Drops the cached provider JWT so the next send signs a fresh one. */
  clearTokenCache(): void
  /** Closes the default HTTP/2 sessions (call on graceful shutdown). */
  close(): void
}
