/**
 * Push notification bond accessor and convenience functions.
 *
 * Bond packages (e.g. `@molecule/api-push-notifications-web-push`) call
 * `setProvider()` during setup. Application code uses the convenience
 * delegates (`send`, `sendMany`, `configure`, etc.) directly.
 *
 * @module
 */

import { bond, get as bondGet, isBonded } from '@molecule/api-bond'

import type {
  DevicePushPlatform,
  DevicePushTarget,
  DeviceSendManyResult,
  NativePushPlatform,
  NativePushProvider,
  NotificationPayload,
  PushNotificationProvider,
  PushSubscription,
  SendManyResult,
  SendOptions,
  SendResult,
  VapidConfig,
  VapidKeys,
} from './types.js'

const BOND_TYPE = 'push-notifications'

/**
 * Registers a push notification provider as the active singleton.
 * Called by bond packages during application startup.
 *
 * @param provider - The push notification provider implementation to bond.
 */
export const setProvider = (provider: PushNotificationProvider): void => {
  bond(BOND_TYPE, provider)
}

/**
 * Retrieves the bonded push notification provider, or `undefined` if none is bonded.
 *
 * @returns The bonded push notification provider, or `undefined`.
 */
export const getProvider = (): PushNotificationProvider | undefined => {
  return bondGet<PushNotificationProvider>(BOND_TYPE)
}

/**
 * Checks whether a push notification provider is currently bonded.
 *
 * @returns `true` if a push notification provider is bonded.
 */
export const hasProvider = (): boolean => {
  return isBonded(BOND_TYPE)
}

/**
 * Retrieves the bonded push notification provider, throwing if none is configured.
 *
 * @returns The bonded push notification provider.
 * @throws {Error} If no push notification provider has been bonded.
 */
export const requireProvider = (): PushNotificationProvider => {
  const provider = getProvider()
  if (!provider) {
    throw new Error(
      `No push notification provider bonded. ` +
        `Call setProvider() with a PushNotificationProvider implementation ` +
        `(e.g. @molecule/api-push-notifications-web-push).`,
    )
  }
  return provider
}

// ── Convenience delegates ──────────────────────────────────────────────

/**
 * Configures VAPID credentials on the bonded push notification provider.
 *
 * @param config - The VAPID configuration containing email, public key, and private key.
 */
export const configure = (config?: VapidConfig): void => {
  requireProvider().configure(config)
}

/**
 * Sends a push notification to a single subscription endpoint.
 *
 * @param subscription - The push subscription containing the client endpoint and encryption keys.
 * @param payload - The notification payload with title and optional display options.
 * @param options - Optional delivery settings: TTL, urgency and topic.
 * @returns The send result containing status code, headers, and response body.
 */
export const send = (
  subscription: PushSubscription,
  payload: NotificationPayload,
  options?: SendOptions,
): Promise<SendResult> => {
  return requireProvider().send(subscription, payload, options)
}

/**
 * Sends a push notification to multiple subscription endpoints. Handles
 * partial failures gracefully — each result includes either the send
 * result or the error for that subscription.
 *
 * @param subscriptions - The push subscriptions to send to.
 * @param payload - The notification payload with title and optional display options.
 * @param options - Optional delivery settings (TTL, urgency, topic) for every message.
 * @returns One result entry per subscription, each containing either `result` or `error`.
 */
export const sendMany = (
  subscriptions: PushSubscription[],
  payload: NotificationPayload,
  options?: SendOptions,
): Promise<SendManyResult[]> => {
  return requireProvider().sendMany(subscriptions, payload, options)
}

/**
 * Generates a new VAPID key pair for push notification authentication.
 *
 * @returns An object containing `publicKey` and `privateKey` strings.
 */
export const generateVapidKeys = (): VapidKeys => {
  return requireProvider().generateVapidKeys()
}

/**
 * Returns the public VAPID key for client-side push subscription requests.
 *
 * @returns The public VAPID key string, or `undefined` if not configured.
 */
export const getPublicKey = (): string | undefined => {
  return requireProvider().getPublicKey()
}

/**
 * Returns the public VAPID key for a browser's `pushManager.subscribe()`, with any
 * provider: one whose key lives behind a service (the molecule.dev hosted bond) is asked
 * for it, and any other answers from {@link getPublicKey}. Serve this from the
 * public-key route rather than `getPublicKey()`, which returns `undefined` on the
 * hosted bond until its key has been fetched.
 *
 * @returns The public VAPID key string, or `undefined` if not configured.
 */
export const fetchPublicKey = async (): Promise<string | undefined> => {
  const provider = requireProvider()
  return provider.fetchPublicKey ? provider.fetchPublicKey() : provider.getPublicKey()
}

// ── Native push providers (FCM / APNs) & unified device routing ────────

/**
 * Registers a native mobile push provider for the given platform (`'fcm'` or `'apn'`).
 *
 * Stored as a named bond under `'push-notifications'`, so it coexists cleanly with the
 * Web Push singleton provider registered via `setProvider()`.
 *
 * @param platform - The native push platform (`'fcm'` or `'apn'`).
 * @param provider - The native push provider implementation to bond.
 */
export const setNativeProvider = (
  platform: NativePushPlatform,
  provider: NativePushProvider,
): void => {
  bond(BOND_TYPE, platform, provider)
}

/**
 * Retrieves the bonded native push provider for a platform, or `undefined` if none is bonded.
 *
 * @param platform - The native push platform (`'fcm'` or `'apn'`).
 * @returns The bonded native push provider, or `undefined`.
 */
export const getNativeProvider = (platform: NativePushPlatform): NativePushProvider | undefined => {
  return bondGet<NativePushProvider>(BOND_TYPE, platform)
}

/**
 * Checks whether a native push provider is bonded for the given platform.
 *
 * @param platform - The native push platform (`'fcm'` or `'apn'`).
 * @returns `true` if a native push provider is bonded for `platform`.
 */
export const hasNativeProvider = (platform: NativePushPlatform): boolean => {
  return isBonded(BOND_TYPE, platform)
}

/**
 * Retrieves the bonded native push provider for a platform, throwing if none is configured.
 *
 * @param platform - The native push platform (`'fcm'` or `'apn'`).
 * @returns The bonded native push provider.
 * @throws {Error} If no native push provider has been bonded for `platform`.
 */
export const requireNativeProvider = (platform: NativePushPlatform): NativePushProvider => {
  const provider = getNativeProvider(platform)
  if (!provider) {
    throw new Error(
      `No native push notification provider bonded for platform '${platform}'. ` +
        `Call setNativeProvider('${platform}', provider) ` +
        `(e.g. @molecule/api-push-notifications-fcm).`,
    )
  }
  return provider
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null

const isWebPushSubscription = (value: unknown): value is PushSubscription => {
  if (!isRecord(value) || typeof value.endpoint !== 'string' || !value.endpoint) {
    return false
  }
  if (!isRecord(value.keys)) return false
  return typeof value.keys.p256dh === 'string' && typeof value.keys.auth === 'string'
}

/**
 * Extracts a native push device token from a stored `pushSubscription` value.
 *
 * Supports `@molecule/api-resource-device`'s `{ registrationId }`, `{ token }`, or a raw string.
 *
 * @param subscription - The stored push subscription payload.
 * @returns The non-empty device registration token, or `undefined` if not present.
 */
export const extractNativeToken = (subscription: unknown): string | undefined => {
  if (typeof subscription === 'string') {
    const trimmed = subscription.trim()
    return trimmed.length > 0 ? trimmed : undefined
  }
  if (!isRecord(subscription)) return undefined
  if (typeof subscription.registrationId === 'string' && subscription.registrationId.trim()) {
    return subscription.registrationId.trim()
  }
  if (typeof subscription.token === 'string' && subscription.token.trim()) {
    return subscription.token.trim()
  }
  return undefined
}

/**
 * Resolves the push delivery platform (`'web'`, `'fcm'`, or `'apn'`) for a device target.
 *
 * Uses explicit `target.pushPlatform` when valid; otherwise infers from `target.pushSubscription`
 * (`endpoint` + `keys` → `'web'`, `registrationType === 'FCM'` → `'fcm'`, `registrationId` → `'apn'`).
 *
 * @param target - A device push target row.
 * @returns The resolved delivery platform.
 */
export const resolveDevicePlatform = (target: DevicePushTarget): DevicePushPlatform => {
  const explicit = target.pushPlatform?.toLowerCase()
  if (explicit === 'web' || explicit === 'fcm' || explicit === 'apn') {
    return explicit
  }
  if (isWebPushSubscription(target.pushSubscription)) {
    return 'web'
  }
  if (isRecord(target.pushSubscription)) {
    if (
      typeof target.pushSubscription.registrationType === 'string' &&
      target.pushSubscription.registrationType.toUpperCase() === 'FCM'
    ) {
      return 'fcm'
    }
    if (typeof target.pushSubscription.registrationId === 'string') {
      return 'apn'
    }
  }
  return 'web'
}

/**
 * Sends a push notification to a single device target, automatically routing across
 * Web Push (`setProvider`) and native mobile push (`setNativeProvider('fcm' | 'apn')`).
 *
 * Works directly with rows returned by `@molecule/api-resource-device`'s
 * `getWithPushSubscription(userId)`.
 *
 * @param target - The device push target containing `pushPlatform` and `pushSubscription`.
 * @param payload - The notification payload with title and optional display options.
 * @param options - Optional delivery settings: TTL, urgency, and topic.
 * @returns The send result containing status code, headers, and response body.
 */
export const sendToDevice = async (
  target: DevicePushTarget,
  payload: NotificationPayload,
  options?: SendOptions,
): Promise<SendResult> => {
  const platform = resolveDevicePlatform(target)
  if (platform === 'web') {
    if (!isWebPushSubscription(target.pushSubscription)) {
      throw new Error(
        'Invalid Web Push subscription: expected { endpoint, keys: { p256dh, auth } }.',
      )
    }
    return send(target.pushSubscription, payload, options)
  }

  const token = extractNativeToken(target.pushSubscription)
  if (!token) {
    throw new Error(
      `Invalid ${platform.toUpperCase()} push subscription: expected a non-empty registrationId or token string.`,
    )
  }
  return requireNativeProvider(platform).send(token, payload, options)
}

/**
 * Sends a push notification to a mixed list of Web, FCM (Android), and APNs (iOS) devices
 * in parallel without aborting on individual failures.
 *
 * Every entry resolves with either `result` or `error` (dead subscriptions/tokens surface
 * in `error` with `statusCode: 404 | 410` for uniform pruning).
 *
 * @param targets - Device rows (e.g. from `deviceService.getWithPushSubscription(userId)`).
 * @param payload - The notification payload to deliver.
 * @param options - Optional delivery settings applied to every message.
 * @returns One result entry per input device target, preserving order.
 */
export const sendToDevices = async (
  targets: DevicePushTarget[],
  payload: NotificationPayload,
  options?: SendOptions,
): Promise<DeviceSendManyResult[]> => {
  const settled = await Promise.allSettled(
    targets.map((target) => sendToDevice(target, payload, options)),
  )

  return settled.map((outcome, index) => {
    const target = targets[index]
    const platform = resolveDevicePlatform(target)
    if (outcome.status === 'fulfilled') {
      return { target, platform, result: outcome.value }
    }
    const error =
      outcome.reason instanceof Error ? outcome.reason : new Error(String(outcome.reason))
    return { target, platform, error }
  })
}
