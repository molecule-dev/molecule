/**
 * Type definitions for the push notification provider interface.
 *
 * These types are provider-agnostic — no dependency on any push notification
 * library (e.g. web-push). Concrete providers implement the
 * `PushNotificationProvider` interface and are wired via the bond system.
 *
 * @module
 */

/**
 * A push subscription representing a client endpoint.
 */
export interface PushSubscription {
  endpoint: string
  keys: {
    p256dh: string
    auth: string
  }
}

/**
 * Notification payload structure.
 */
export interface NotificationPayload {
  title: string
  options?: {
    body?: string
    icon?: string
    badge?: string
    image?: string
    tag?: string
    data?: Record<string, unknown>
    actions?: Array<{
      action: string
      title: string
      icon?: string
    }>
    requireInteraction?: boolean
    silent?: boolean
  }
}

/**
 * How the push service should deliver one message: the Web Push protocol's TTL, Urgency and
 * Topic headers (RFC 8030 §5). Every field is optional; a provider leaves an unset one to the
 * push service's default.
 */
export interface SendOptions {
  /**
   * Seconds the push service keeps the message for a device that is offline, after which it
   * is dropped undelivered. `0` means deliver now or never. The web-push default is four weeks,
   * so set this for anything that goes stale (a sign-in code, a time-limited approval).
   */
  ttl?: number
  /**
   * How soon the device should be woken for it. `high` is for messages the user must act on
   * now; phones on battery saver may hold `normal` and lower.
   */
  urgency?: 'very-low' | 'low' | 'normal' | 'high'
  /**
   * A label (up to 32 URL-safe base64 characters) that replaces any message with the same topic
   * still waiting for an offline device, so only the latest one arrives.
   */
  topic?: string
}

/**
 * Result of sending a single push notification.
 */
export interface SendResult {
  statusCode: number
  headers: Record<string, string>
  body: string
}

/**
 * Result entry when sending to multiple subscriptions.
 *
 * Exactly one of `result` / `error` is set per entry. A dead subscription
 * (HTTP 404/410 from the push service) is a FAILURE: it arrives in `error`
 * (provider errors such as web-push's `WebPushError` carry a `statusCode`),
 * never as a resolved `result` — prune stored subscriptions by inspecting
 * `error`, not `result`.
 */
export interface SendManyResult {
  subscription: PushSubscription
  result?: SendResult
  error?: Error
}

/**
 * VAPID configuration for push notification authentication.
 */
export interface VapidConfig {
  email: string
  publicKey: string
  privateKey: string
}

/**
 * VAPID key pair returned by key generation.
 */
export interface VapidKeys {
  publicKey: string
  privateKey: string
}

/**
 * Push notification provider interface that all implementations must satisfy.
 */
export interface PushNotificationProvider {
  /**
   * Configure VAPID credentials for push notifications.
   */
  configure(config?: VapidConfig): void

  /**
   * Sends a push notification to a single subscription endpoint, with optional delivery
   * settings (`options`: TTL, urgency, topic).
   */
  send(
    subscription: PushSubscription,
    payload: NotificationPayload,
    options?: SendOptions,
  ): Promise<SendResult>

  /**
   * Sends a push notification to multiple subscriptions, handling
   * partial failures gracefully. `options` applies to every message.
   */
  sendMany(
    subscriptions: PushSubscription[],
    payload: NotificationPayload,
    options?: SendOptions,
  ): Promise<SendManyResult[]>

  /**
   * Generates a new VAPID key pair for push notification authentication.
   */
  generateVapidKeys(): VapidKeys

  /**
   * Returns the public VAPID key for client-side subscription requests,
   * or `undefined` if VAPID is not configured. A provider whose key lives behind a
   * service call returns its cache here and implements {@link fetchPublicKey}.
   */
  getPublicKey(): string | undefined

  /**
   * Returns the public VAPID key when the provider has to ask a service for it (the
   * molecule.dev hosted bond): it fetches the key once, caches it for
   * {@link getPublicKey}, and resolves to it. A provider that holds its key leaves this
   * out. Callers use the core's `fetchPublicKey()`, which falls back to
   * `getPublicKey()`.
   */
  fetchPublicKey?(): Promise<string | undefined>
}

/**
 * Native mobile push delivery platform supported alongside Web Push.
 *
 * - `'fcm'` — Firebase Cloud Messaging (Android, and iOS apps using Firebase Messaging)
 * - `'apn'` — Apple Push Notification service (iOS / iPadOS)
 */
export type NativePushPlatform = 'fcm' | 'apn'

/**
 * Any push delivery platform stored on a user device row (`@molecule/api-resource-device`).
 */
export type DevicePushPlatform = 'web' | NativePushPlatform

/**
 * Native push subscription shape stored by `@molecule/api-resource-device`.
 */
export interface NativePushSubscription {
  /** Native device registration token (FCM token or APNs device token). */
  registrationId: string
  /** Optional registration marker (e.g. `'FCM'`). */
  registrationType?: string
}

/**
 * A device push target returned by `@molecule/api-resource-device`'s
 * `getWithPushSubscription(userId)` (or constructed directly).
 */
export interface DevicePushTarget {
  /** Optional device record identifier for pruning dead subscriptions. */
  id?: string
  /** Target platform (`'web'`, `'fcm'`, or `'apn'`). Inferred from `pushSubscription` when omitted. */
  pushPlatform?: string | null
  /** Stored subscription payload (Web `PushSubscription`, `NativePushSubscription`, or raw token string). */
  pushSubscription: unknown
}

/**
 * Result entry when sending to multiple native device tokens.
 *
 * Dead/unregistered tokens MUST surface in `error` with `statusCode: 410` (or `404`),
 * matching Web Push semantics so callers prune dead device tokens uniformly.
 */
export interface NativeSendManyResult {
  /** The target device registration token. */
  token: string
  /** Populated when delivery succeeded. */
  result?: SendResult
  /** Populated when delivery failed (e.g. unregistered token with `statusCode: 410`). */
  error?: Error
}

/**
 * Result entry returned by `sendToDevices()` for a mixed web + native device fan-out.
 */
export interface DeviceSendManyResult {
  /** The original device target entry. */
  target: DevicePushTarget
  /** The resolved delivery platform for this target. */
  platform: DevicePushPlatform
  /** Populated when delivery succeeded. */
  result?: SendResult
  /** Populated when delivery failed (inspect `error.statusCode` for `404`/`410` pruning). */
  error?: Error
}

/**
 * Provider interface for native mobile push delivery (`'fcm'` or `'apn'`).
 *
 * Bond implementations via `setNativeProvider('fcm', provider)` or
 * `setNativeProvider('apn', provider)` alongside the Web Push singleton provider.
 */
export interface NativePushProvider {
  /** Primary native platform served by this provider. */
  readonly platform: NativePushPlatform

  /**
   * Sends a push notification to a single native device token.
   *
   * Throws an error with `statusCode: 410` when the push service reports the token
   * as unregistered/expired so callers can prune it.
   */
  send(token: string, payload: NotificationPayload, options?: SendOptions): Promise<SendResult>

  /**
   * Sends a push notification to multiple native device tokens, capturing
   * per-token failures without aborting the batch.
   */
  sendMany(
    tokens: string[],
    payload: NotificationPayload,
    options?: SendOptions,
  ): Promise<NativeSendManyResult[]>
}
