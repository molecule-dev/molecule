/**
 * Telnyx SMS provider configuration, option and wire types.
 *
 * @module
 */

import type {
  BulkSMSMessage,
  BulkSMSResult,
  SMSOptions,
  SMSProvider,
  SMSResult,
  SMSStatus,
} from '@molecule/api-sms'

/**
 * Configuration for the Telnyx SMS provider. Every field is optional: an
 * omitted field falls back to its environment variable, which is read on
 * EVERY call (never cached), so secrets resolved after startup are honored.
 */
export interface TelnyxSMSConfig {
  /** Telnyx API v2 key. Falls back to `process.env.TELNYX_API_KEY`. */
  apiKey?: string

  /** Default sender in E.164 format (or an alphanumeric sender ID). Falls back to `process.env.TELNYX_FROM_NUMBER`. */
  defaultFrom?: string

  /** Messaging profile ID for number-pool sending or alphanumeric sender IDs. Falls back to `process.env.TELNYX_MESSAGING_PROFILE_ID`. */
  messagingProfileId?: string

  /** API base URL including the `/v2` path. Falls back to `process.env.TELNYX_BASE_URL`, then `https://api.telnyx.com/v2`. */
  baseUrl?: string

  /** Per-request timeout in milliseconds. Defaults to 30 000. */
  timeoutMs?: number
}

/**
 * Telnyx send options: the core `SMSOptions` plus Telnyx MMS and webhook
 * settings. Plain `SMSOptions` (what `@molecule/api-sms`'s `send()` passes)
 * remain valid.
 */
export interface TelnyxSMSOptions extends SMSOptions {
  /** Public media URLs; any entry turns the message into an MMS (US/Canada numbers only). */
  mediaUrls?: string[]

  /** MMS subject line. */
  subject?: string

  /** Messaging profile for this message, overriding config and env. Always sent when given. */
  messagingProfileId?: string

  /** Fallback delivery-status webhook URL, tried when `callbackUrl` fails. */
  webhookFailoverUrl?: string

  /** Whether the messaging profile's own webhooks also receive this message's events (Telnyx default: true). */
  useProfileWebhooks?: boolean
}

/**
 * One message in a Telnyx bulk send — a core `BulkSMSMessage` whose options
 * may carry Telnyx MMS/webhook settings.
 */
export interface TelnyxBulkSMSMessage extends BulkSMSMessage {
  /** Per-message send options. */
  options?: TelnyxSMSOptions
}

/**
 * The `SMSProvider` returned by `createProvider()`. Assignable to the core
 * interface; its `send()`/`sendBulk()` additionally accept Telnyx options.
 */
export interface TelnyxSMSProvider extends SMSProvider {
  /**
   * Sends one SMS (or an MMS when `options.mediaUrls` is non-empty).
   *
   * @param to - Recipient phone number in E.164 format.
   * @param message - Message body text (may be empty for an MMS with media).
   * @param options - Core send options plus Telnyx extras.
   * @returns The Telnyx message id, normalized status and recipient.
   */
  send(to: string, message: string, options?: TelnyxSMSOptions): Promise<SMSResult>

  /**
   * Sends messages one after another, recording each failure as a failed result.
   *
   * @param messages - Messages to send.
   * @returns Aggregated results for the batch.
   */
  sendBulk(messages: TelnyxBulkSMSMessage[]): Promise<BulkSMSResult>

  /**
   * Looks up a message's current delivery status with `GET /messages/{id}`.
   *
   * @param messageId - The id `send()` returned.
   * @returns The normalized delivery status.
   */
  getStatus(messageId: string): Promise<SMSStatus>
}

/**
 * One recipient on a Telnyx message record. Known `status` values: `scheduled`,
 * `queued`, `sending`, `sent`, `delivered`, `delivery_unconfirmed`,
 * `delivery_failed`, `sending_failed`, `expired` (inbound messages report
 * `webhook_delivered` / `webhook_failed`).
 */
export interface TelnyxMessageRecipient {
  /** Recipient number in E.164 format. */
  phone_number?: string

  /** Telnyx delivery status for this recipient. */
  status?: string
}

/**
 * One entry of a Telnyx `errors` array (on an error response, or on a message
 * record whose delivery failed).
 */
export interface TelnyxErrorObject {
  /** Telnyx error code, e.g. `"40300"`. */
  code?: string

  /** Short error title. */
  title?: string

  /** Longer, human-readable explanation. */
  detail?: string
}

/**
 * The subset of a Telnyx message record (`data` of `POST /messages` and
 * `GET /messages/{id}`, `data.payload` of a `message.*` webhook) this bond reads.
 */
export interface TelnyxMessage {
  /** Telnyx message id. */
  id: string

  /** `outbound` or `inbound`. */
  direction?: string

  /** `SMS` or `MMS`. */
  type?: string

  /** The sending number or sender ID. */
  from?: string

  /** Recipients with their delivery status. */
  to: TelnyxMessageRecipient[]

  /** Message body text. */
  text?: string

  /** Delivery errors reported for this message (empty when none). */
  errors: TelnyxErrorObject[]

  /** ISO 8601 time the message was handed to the carrier. */
  sent_at?: string

  /** ISO 8601 time the message reached its final status. */
  completed_at?: string
}

/**
 * A Telnyx error response body: `{ errors: [{ code, title, detail }] }`.
 */
export interface TelnyxErrorBody {
  /** The errors Telnyx reported. */
  errors: TelnyxErrorObject[]
}

/**
 * The JSON body this bond sends to `POST /messages` (or `/messages/schedule`
 * with `send_at`).
 */
export interface TelnyxSendMessageRequest {
  /** Recipient in E.164 format. */
  to: string

  /** Sending number, short code or alphanumeric sender ID. */
  from?: string

  /** Messaging profile (number pool, alphanumeric sender ID). */
  messaging_profile_id?: string

  /** Message body. */
  text?: string

  /** MMS subject. */
  subject?: string

  /** MMS media URLs. */
  media_urls?: string[]

  /** Per-message delivery-status webhook. */
  webhook_url?: string

  /** Fallback delivery-status webhook. */
  webhook_failover_url?: string

  /** Whether the profile's webhooks also receive this message's events. */
  use_profile_webhooks?: boolean

  /** ISO 8601 time to send a scheduled message. */
  send_at?: string
}

/**
 * Request headers in either shape a server hands over: Node's
 * `IncomingHttpHeaders`-style record or a fetch `Headers` object.
 */
export type TelnyxWebhookHeaders = Headers | Record<string, string | string[] | undefined>

/**
 * Options for verifying a Telnyx webhook signature.
 */
export interface VerifyTelnyxWebhookOptions {
  /** Base64 Ed25519 public key. Falls back to `process.env.TELNYX_PUBLIC_KEY`. */
  publicKey?: string

  /** Maximum age (and clock skew) of `telnyx-timestamp`, in seconds. Defaults to 300. */
  toleranceSeconds?: number

  /** The current time, for tests. Defaults to `Date.now()`. */
  now?: Date | number
}

/**
 * A verified, parsed Telnyx webhook event.
 */
export interface TelnyxWebhookEvent {
  /** Event id (`data.id`), unique per event — use it to ignore Telnyx's retries. */
  id: string

  /** `data.event_type`, e.g. `message.sent`, `message.finalized`, `message.received`. */
  eventType: string

  /** `data.occurred_at`, when present. */
  occurredAt?: string

  /** The message record (`data.payload`) of a `message.*` event. */
  message?: TelnyxMessage

  /** The core delivery status of an outbound message event (undefined for inbound messages). */
  status?: SMSStatus

  /** The full parsed JSON body. */
  body: Record<string, unknown>
}
