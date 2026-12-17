/**
 * OneSignal implementation of `NativePushProvider`.
 *
 * Talks to OneSignal's REST API with the runtime's global `fetch` — no OneSignal SDK.
 * `send()` / `sendMany()` take the strings a device table stores (a OneSignal
 * subscription ID or a raw device token); `sendToTarget()` takes an explicit target.
 *
 * @see https://documentation.onesignal.com/reference/push-notification
 *
 * @module
 */

// Side-effect import: registers this bond's secret definitions even when
// provider.js is imported directly (not through the package barrel).
import './secrets.js'

import type {
  NativePushPlatform,
  NativeSendManyResult,
  NotificationPayload,
  SendOptions,
  SendResult,
} from '@molecule/api-push-notifications'

import { OneSignalNotSubscribedError } from './errors.js'
import { buildOneSignalNotification } from './notification.js'
import { createNotification } from './transport.js'
import type {
  OneSignalConfig,
  OneSignalPushNotificationProvider,
  OneSignalSendResult,
  OneSignalTarget,
} from './types.js'

/**
 * A OneSignal subscription ID is always a UUID (the API rejects anything else in
 * `include_subscription_ids`); an FCM registration token or APNs device token never is.
 */
const SUBSCRIPTION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** OneSignal's limit on subscription IDs in one request. */
const MAX_SUBSCRIPTION_IDS_PER_REQUEST = 20_000

/** OneSignal's limit on raw device tokens in one request. */
const MAX_TOKENS_PER_REQUEST = 2_000

/**
 * Splits a list into consecutive chunks.
 * @param items - The list to split.
 * @param size - The most items per chunk.
 * @returns The chunks, in order.
 */
const chunk = <T>(items: T[], size: number): T[][] => {
  const chunks: T[][] = []
  for (let start = 0; start < items.length; start += size) {
    chunks.push(items.slice(start, start + size))
  }
  return chunks
}

/**
 * OneSignal REST implementation of `NativePushProvider`.
 */
class OneSignalPushProvider implements OneSignalPushNotificationProvider {
  private config: OneSignalConfig

  /**
   * Creates a OneSignal push provider. Nothing is read or requested until a send.
   *
   * @param config - Optional credential, base URL and platform overrides.
   */
  constructor(config: OneSignalConfig = {}) {
    this.config = { ...config }
  }

  /**
   * The native platform a raw device token is sent as (`'fcm'` unless configured).
   *
   * @returns `'fcm'` or `'apn'`.
   */
  get platform(): NativePushPlatform {
    return this.config.platform ?? 'fcm'
  }

  /**
   * Replaces the credential and base URL overrides; fields left out are read from the
   * environment on each send. `platform` keeps its current value unless one is given.
   *
   * @param config - The new overrides. Omit to go back to environment variables only.
   */
  configure(config: OneSignalConfig = {}): void {
    this.config = { ...config, platform: config.platform ?? this.config.platform }
  }

  /**
   * Chooses the OneSignal target for strings from a device table: UUIDs are OneSignal
   * subscription IDs, anything else is a raw device token of this provider's platform.
   *
   * @param recipients - Trimmed strings that are all subscription IDs or all raw tokens.
   * @returns The target for `sendToTarget()`.
   */
  private targetFor(recipients: string[]): OneSignalTarget {
    return SUBSCRIPTION_ID_PATTERN.test(recipients[0] ?? '')
      ? { subscriptionIds: recipients }
      : { tokens: recipients, platform: this.platform }
  }

  /**
   * Sends one notification to an explicit OneSignal target in a single request.
   *
   * @param target - Subscription IDs, external IDs, or raw tokens with their platform.
   * @param payload - The notification payload with title and optional options.
   * @param options - Optional delivery settings (`ttl`, `urgency`, `topic`).
   * @returns The response, the notification ID and any unsubscribed subscription IDs.
   */
  async sendToTarget(
    target: OneSignalTarget,
    payload: NotificationPayload,
    options?: SendOptions,
  ): Promise<OneSignalSendResult> {
    return createNotification(buildOneSignalNotification(target, payload, options), this.config)
  }

  /**
   * Sends a push notification to a single stored device string: a OneSignal subscription
   * ID (a UUID) or a raw device token for this provider's platform.
   *
   * @param token - The OneSignal subscription ID or raw device token.
   * @param payload - The notification payload with title and optional options.
   * @param options - Optional delivery settings (`ttl`, `urgency`, `topic`).
   * @returns The OneSignal response status, headers, and body.
   */
  async send(
    token: string,
    payload: NotificationPayload,
    options?: SendOptions,
  ): Promise<SendResult> {
    return this.sendToTarget(this.targetFor([token.trim()]), payload, options)
  }

  /**
   * Sends one batch and writes each recipient's outcome into `results`. Never rejects:
   * a failed request becomes the `error` of every recipient in the batch.
   *
   * @param indexes - Positions in `tokens` (and `results`) this batch covers.
   * @param tokens - The caller's full token list.
   * @param results - The result list being filled in.
   * @param payload - The notification payload to deliver.
   * @param options - Optional delivery settings.
   */
  private async sendBatch(
    indexes: number[],
    tokens: string[],
    results: NativeSendManyResult[],
    payload: NotificationPayload,
    options?: SendOptions,
  ): Promise<void> {
    const recipients = indexes.map((index) => tokens[index].trim())
    try {
      const result = await this.sendToTarget(this.targetFor(recipients), payload, options)
      const unsubscribed = new Set(result.unsubscribed)
      indexes.forEach((index, position) => {
        const recipient = recipients[position]
        if (unsubscribed.has(recipient)) {
          results[index].error = new OneSignalNotSubscribedError([recipient])
        } else {
          results[index].result = result
        }
      })
    } catch (error) {
      indexes.forEach((index, position) => {
        results[index].error =
          error instanceof OneSignalNotSubscribedError
            ? new OneSignalNotSubscribedError([recipients[position]], error.reasons)
            : error instanceof Error
              ? error
              : new Error(String(error))
      })
    }
  }

  /**
   * Sends a push notification to many stored device strings with as few requests as
   * possible: one per 20,000 subscription IDs and one per 2,000 raw tokens.
   *
   * @param tokens - OneSignal subscription IDs and/or raw device tokens.
   * @param payload - The notification payload to deliver.
   * @param options - Optional delivery settings applied to every message.
   * @returns One entry per token, in order, with either `result` or `error`.
   */
  async sendMany(
    tokens: string[],
    payload: NotificationPayload,
    options?: SendOptions,
  ): Promise<NativeSendManyResult[]> {
    const results: NativeSendManyResult[] = tokens.map((token) => ({ token }))
    const subscriptionIndexes: number[] = []
    const tokenIndexes: number[] = []
    tokens.forEach((token, index) => {
      const recipient = typeof token === 'string' ? token.trim() : ''
      if (!recipient) {
        results[index].error = new TypeError(
          'OneSignal needs a non-empty subscription ID or device token.',
        )
      } else if (SUBSCRIPTION_ID_PATTERN.test(recipient)) {
        subscriptionIndexes.push(index)
      } else {
        tokenIndexes.push(index)
      }
    })

    const batches = [
      ...chunk(subscriptionIndexes, MAX_SUBSCRIPTION_IDS_PER_REQUEST),
      ...chunk(tokenIndexes, MAX_TOKENS_PER_REQUEST),
    ]
    await Promise.all(
      batches.map((indexes) => this.sendBatch(indexes, tokens, results, payload, options)),
    )
    return results
  }
}

/**
 * Creates a OneSignal `NativePushProvider`. Use it to bond a second platform, for example
 * `setNativeProvider('apn', createProvider({ platform: 'apn' }))`, or to send through a
 * second OneSignal app with its own `appId` and `apiKey`.
 *
 * @param config - Optional credential, base URL and platform overrides.
 * @returns A `OneSignalPushNotificationProvider` instance.
 */
export function createProvider(config?: OneSignalConfig): OneSignalPushNotificationProvider {
  return new OneSignalPushProvider(config)
}

let _instance: OneSignalPushNotificationProvider | undefined

/**
 * Lazily-initialized OneSignal push provider (platform `'fcm'`, credentials from the
 * environment). Created on first property access via a `Proxy` so no work is done at
 * import time.
 */
export const provider: OneSignalPushNotificationProvider = new Proxy(
  {} as OneSignalPushNotificationProvider,
  {
    get(_, prop, receiver) {
      if (!_instance) _instance = createProvider()
      return Reflect.get(_instance, prop, receiver)
    },
    set(_, prop, value) {
      if (!_instance) _instance = createProvider()
      return Reflect.set(_instance, prop, value)
    },
  },
)
