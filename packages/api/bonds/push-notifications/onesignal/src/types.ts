/**
 * Type definitions for the OneSignal push notification provider.
 *
 * @module
 */

import type {
  DevicePushPlatform,
  NativePushPlatform,
  NativePushProvider,
  NotificationPayload,
  SendOptions,
  SendResult,
} from '@molecule/api-push-notifications'

/**
 * Configuration accepted by `createProvider()` and `provider.configure()`. Every field is
 * optional: a credential left out is read from the environment on each send, never cached.
 */
export interface OneSignalConfig {
  /** OneSignal App ID (a UUID). Defaults to `ONESIGNAL_APP_ID`. */
  appId?: string
  /** OneSignal App API key (starts with `os_v2_app_`). Defaults to `ONESIGNAL_API_KEY`. */
  apiKey?: string
  /** REST API base URL. Defaults to `ONESIGNAL_BASE_URL`, then `https://api.onesignal.com`. */
  baseUrl?: string
  /**
   * Which native platform `send()` / `sendMany()` use for a RAW device token: `'fcm'` (the
   * default) sends it as an Android FCM registration token, `'apn'` as an APNs device token.
   * OneSignal subscription IDs (UUIDs) are sent the same way on either platform.
   */
  platform?: NativePushPlatform
}

/** Target OneSignal subscriptions by their OneSignal subscription ID (a UUID). */
export interface OneSignalSubscriptionTarget {
  /** OneSignal subscription IDs (`OneSignal.User.PushSubscription.id` in the client SDK). */
  subscriptionIds: string[]
  /** Not allowed together with `subscriptionIds`: one target kind per send. */
  externalIds?: never
  /** Not allowed together with `subscriptionIds`: one target kind per send. */
  tokens?: never
  /** Only used with `tokens`. */
  platform?: never
}

/** Target users by external ID: every push subscription of each user receives the message. */
export interface OneSignalExternalIdTarget {
  /** Your own user IDs, as the client passed them to `OneSignal.login()`. */
  externalIds: string[]
  /** Not allowed together with `externalIds`: one target kind per send. */
  subscriptionIds?: never
  /** Not allowed together with `externalIds`: one target kind per send. */
  tokens?: never
  /** Only used with `tokens`. */
  platform?: never
}

/**
 * Target raw push tokens. OneSignal calls this targeting "not recommended" and registers a
 * token it does not know as a new subscription; prefer subscription IDs or external IDs.
 */
export interface OneSignalTokenTarget {
  /** Raw device tokens, all of the one `platform`. */
  tokens: string[]
  /**
   * What the tokens are: `'fcm'` Android FCM registration tokens (`include_android_reg_ids`),
   * `'apn'` APNs device tokens (`include_ios_tokens`), `'web'` Chrome web push registration
   * IDs (`include_chrome_web_reg_ids`).
   */
  platform: DevicePushPlatform
  /** Not allowed together with `tokens`: one target kind per send. */
  subscriptionIds?: never
  /** Not allowed together with `tokens`: one target kind per send. */
  externalIds?: never
}

/**
 * Who a notification goes to: exactly one of `{ subscriptionIds }`, `{ externalIds }` or
 * `{ tokens, platform }`. OneSignal accepts one targeting method per request.
 */
export type OneSignalTarget =
  OneSignalSubscriptionTarget | OneSignalExternalIdTarget | OneSignalTokenTarget

/** Text keyed by language code. OneSignal requires the `en` entry. */
export interface OneSignalLocalizedText {
  /** The text shown to every recipient (OneSignal's required default language). */
  en: string
}

/** An action button on an Android or iOS notification. */
export interface OneSignalButton {
  /** Identifier the app receives when the button is tapped. */
  id: string
  /** Button label. */
  text: string
  /** Local name of the button's icon. */
  icon?: string
}

/**
 * The create-notification request body this bond sends, without `app_id` (added from
 * configuration when the request is made). Field names are OneSignal's own.
 */
export interface OneSignalNotification {
  /** Always `'push'`: this bond only sends push notifications. */
  target_channel: 'push'
  /** OneSignal subscription IDs to send to. */
  include_subscription_ids?: string[]
  /** External IDs (your user IDs) to send to. */
  include_aliases?: { external_id: string[] }
  /** Raw Android FCM registration tokens to send to. */
  include_android_reg_ids?: string[]
  /** Raw APNs device tokens to send to. */
  include_ios_tokens?: string[]
  /** Raw Chrome web push registration IDs to send to. */
  include_chrome_web_reg_ids?: string[]
  /** Notification title. */
  headings?: OneSignalLocalizedText
  /** Notification message. Required by OneSignal unless `content_available` is set. */
  contents?: OneSignalLocalizedText
  /** Marks a background (data-only) notification with nothing shown to the user. */
  content_available?: true
  /** Custom data handed to the app with the notification. */
  data?: Record<string, unknown>
  /** Delivery priority: `10` high, `5` normal. */
  priority?: 5 | 10
  /** Seconds the push service keeps the message for an offline device (0 to 2,419,200). */
  ttl?: number
  /** Mobile push: a newer notification with the same ID replaces the older one. */
  collapse_id?: string
  /** Web push: a newer notification with the same topic replaces the older one. */
  web_push_topic?: string
  /** Icon URL for Chrome web push. */
  chrome_web_icon?: string
  /** Icon URL for Firefox web push. */
  firefox_icon?: string
  /** Large icon (local name or URL) for Android. */
  large_icon?: string
  /** Monochrome status-bar icon URL for Chrome web push on Android. */
  chrome_web_badge?: string
  /** How `ios_badgeCount` is applied: this bond always sets the app badge to the count. */
  ios_badgeType?: 'SetTo'
  /** The iOS app badge number. */
  ios_badgeCount?: number
  /** Large image URL for Chrome web push. */
  chrome_web_image?: string
  /** Large image (local name or URL) for Android. */
  big_picture?: string
  /** iOS media attachments, keyed by an attachment ID. */
  ios_attachments?: Record<string, string>
  /** Action buttons for Android and iOS (OneSignal allows at most 3). */
  buttons?: OneSignalButton[]
}

/**
 * The outcome of one accepted create-notification request: the core `SendResult`
 * (`statusCode`, `headers`, raw `body`) plus what OneSignal reported about it.
 */
export interface OneSignalSendResult extends SendResult {
  /** OneSignal's ID for the created notification, or `undefined` if the response had none. */
  notificationId: string | undefined
  /**
   * Subscription IDs from the request that OneSignal skipped because they are unsubscribed
   * (its `errors.invalid_player_ids`). The rest of the recipients were sent to. Delete these
   * from your device table. Always empty for external-ID and raw-token targets.
   */
  unsubscribed: string[]
}

/** A OneSignal error response body, normalized from the API's several `errors` shapes. */
export interface OneSignalErrorBody {
  /** Error messages: string entries as sent, or the `title` of `{ code, title }` entries. */
  errors: string[]
  /** The `code` of the first `{ code, title }` entry, when the body carried one. */
  code: string | undefined
}

/**
 * The `NativePushProvider` implemented by `@molecule/api-push-notifications-onesignal`,
 * with explicit OneSignal targeting added.
 */
export interface OneSignalPushNotificationProvider extends NativePushProvider {
  /**
   * Replaces the provider's configuration. Fields left out go back to their environment
   * variables (read on each send); call with no argument to clear every override.
   * `platform` keeps its current value unless a new one is given.
   *
   * @param config - The new overrides. Omit to go back to environment variables only.
   */
  configure(config?: OneSignalConfig): void

  /**
   * Sends ONE notification to an explicit OneSignal target (subscription IDs, external IDs
   * or raw tokens) in a single request. Resolves when OneSignal sent it to at least one
   * recipient and rejects with `OneSignalNotSubscribedError` (`statusCode: 410`) when it
   * reached none. One request holds at most 20,000 subscription or external IDs, or 2,000
   * raw tokens.
   *
   * @param target - One of `{ subscriptionIds }`, `{ externalIds }` or `{ tokens, platform }`.
   * @param payload - The notification payload with title and optional options.
   * @param options - Optional delivery settings (`ttl`, `urgency`, `topic`).
   * @returns The response, the notification ID and any unsubscribed subscription IDs.
   */
  sendToTarget(
    target: OneSignalTarget,
    payload: NotificationPayload,
    options?: SendOptions,
  ): Promise<OneSignalSendResult>
}
