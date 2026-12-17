/**
 * Maps a Molecule `NotificationPayload` and `SendOptions` to a OneSignal
 * create-notification request body.
 *
 * @see https://documentation.onesignal.com/reference/push-notification
 *
 * @module
 */

import type { NotificationPayload, SendOptions } from '@molecule/api-push-notifications'

import type { OneSignalNotification, OneSignalTarget } from './types.js'

/** The longest OneSignal keeps a message for an offline device: 28 days, in seconds. */
const MAX_TTL_SECONDS = 2_419_200

/** The most action buttons OneSignal accepts on an Android or iOS notification. */
const MAX_BUTTONS = 3

/**
 * Checks a recipient list before it is sent: an empty list or a blank entry never reaches
 * OneSignal, which would otherwise answer with an opaque 400.
 *
 * @param recipients - The subscription IDs, external IDs or tokens of one target.
 * @returns The same list.
 * @throws {TypeError} If the list is empty or holds a blank or non-string entry.
 */
function requireRecipients(recipients: string[]): string[] {
  const valid =
    Array.isArray(recipients) &&
    recipients.length > 0 &&
    recipients.every((recipient) => typeof recipient === 'string' && recipient.trim() !== '')
  if (!valid) {
    throw new TypeError(
      'OneSignal needs at least one recipient, and every recipient must be a non-empty string.',
    )
  }
  return recipients
}

/**
 * Turns a target into OneSignal's targeting fields (one targeting method per request).
 *
 * @param target - Subscription IDs, external IDs, or raw tokens with their platform.
 * @returns The single `include_*` field for that target.
 * @throws {TypeError} If the target has no recipients or an unknown token platform.
 */
function targetFields(target: OneSignalTarget): Partial<OneSignalNotification> {
  if (target.subscriptionIds !== undefined) {
    return { include_subscription_ids: requireRecipients(target.subscriptionIds) }
  }
  if (target.externalIds !== undefined) {
    return { include_aliases: { external_id: requireRecipients(target.externalIds) } }
  }
  const tokens = requireRecipients(target.tokens)
  // Typed as a plain string so the `default` branch can name a value TypeScript rules out
  // (an untyped caller, or a device row's `pushPlatform` cast to the union).
  const platform: string = target.platform
  switch (platform) {
    case 'fcm':
      return { include_android_reg_ids: tokens }
    case 'apn':
      return { include_ios_tokens: tokens }
    case 'web':
      return { include_chrome_web_reg_ids: tokens }
    default:
      throw new TypeError(
        `Unknown OneSignal token platform '${platform}': use 'fcm', 'apn' or 'web'.`,
      )
  }
}

/**
 * Builds the OneSignal create-notification body (without `app_id`) for a Molecule
 * `NotificationPayload` and `SendOptions`.
 *
 * The mapping: `title` + `options.body` become `headings` + `contents`; a payload with no
 * body sends its title as `contents`, because OneSignal rejects a notification without
 * message text. `options.silent` sends a background notification (`content_available`,
 * priority 5, nothing shown). `options.data` becomes `data` as-is. `icon` sets the Chrome,
 * Firefox and Android large icons; `image` the Chrome image, Android big picture and iOS
 * attachment; an all-digit `badge` sets the iOS badge count and any other `badge` is the
 * Chrome badge icon URL. `actions` become mobile `buttons` (the first 3; OneSignal's web
 * buttons need a URL the payload does not carry). `requireInteraction` has no OneSignal
 * field and is ignored. From `SendOptions`: `ttl` is clamped to 0..2,419,200 seconds,
 * `urgency` `'high'` is priority 10 and anything lower priority 5, and `topic` (or else the
 * payload's `tag`) is both `collapse_id` and `web_push_topic`.
 *
 * @param target - Who receives it: subscription IDs, external IDs, or raw tokens.
 * @param payload - The Molecule notification payload.
 * @param options - Optional delivery settings (TTL, urgency, topic).
 * @returns The request body for `createNotification()`.
 * @throws {TypeError} If the target has no recipients or an unknown token platform.
 */
export function buildOneSignalNotification(
  target: OneSignalTarget,
  payload: NotificationPayload,
  options?: SendOptions,
): OneSignalNotification {
  const notification: OneSignalNotification = { target_channel: 'push', ...targetFields(target) }
  const opts = payload.options

  if (opts?.silent) {
    notification.content_available = true
    notification.priority = 5
  } else {
    if (opts?.body) {
      notification.headings = { en: payload.title }
      notification.contents = { en: opts.body }
    } else {
      notification.contents = { en: payload.title }
    }
    if (options?.urgency !== undefined) {
      notification.priority = options.urgency === 'high' ? 10 : 5
    }
    if (opts?.icon) {
      notification.chrome_web_icon = opts.icon
      notification.firefox_icon = opts.icon
      notification.large_icon = opts.icon
    }
    if (opts?.image) {
      notification.chrome_web_image = opts.image
      notification.big_picture = opts.image
      notification.ios_attachments = { id: opts.image }
    }
    if (opts?.actions && opts.actions.length > 0) {
      notification.buttons = opts.actions.slice(0, MAX_BUTTONS).map((action) => ({
        id: action.action,
        text: action.title,
        ...(action.icon ? { icon: action.icon } : {}),
      }))
    }
  }

  if (opts?.badge && /^\d+$/.test(opts.badge)) {
    notification.ios_badgeType = 'SetTo'
    notification.ios_badgeCount = Number.parseInt(opts.badge, 10)
  } else if (opts?.badge && !opts.silent) {
    notification.chrome_web_badge = opts.badge
  }

  if (opts?.data && Object.keys(opts.data).length > 0) {
    notification.data = opts.data
  }

  if (options?.ttl !== undefined && Number.isFinite(options.ttl)) {
    notification.ttl = Math.min(MAX_TTL_SECONDS, Math.max(0, Math.floor(options.ttl)))
  }

  const collapseId = options?.topic || opts?.tag
  if (collapseId) {
    notification.collapse_id = collapseId
    notification.web_push_topic = collapseId
  }

  return notification
}
