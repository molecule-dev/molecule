/**
 * Plivo SMS provider types: the bond's configuration, its Plivo-specific send
 * options, and the Plivo Messaging API wire shapes it reads and writes.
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
 * Configuration for the Plivo SMS provider. Every credential falls back to its
 * environment variable, which is read on EACH call (never cached at import),
 * so secrets resolved into `process.env` after startup are honored.
 */
export interface PlivoSMSConfig {
  /** Plivo Auth ID. Defaults to `process.env.PLIVO_AUTH_ID`. */
  authId?: string

  /** Plivo Auth Token. Defaults to `process.env.PLIVO_AUTH_TOKEN`. */
  authToken?: string

  /** Default sender: a Plivo number in E.164 format or an approved sender ID. Defaults to `process.env.PLIVO_FROM_NUMBER`. */
  defaultFrom?: string

  /** REST API base URL including `/v1`. Defaults to `process.env.PLIVO_BASE_URL`, then `https://api.plivo.com/v1`. */
  baseUrl?: string

  /** Per-request timeout in milliseconds (default 30 000). */
  timeoutMs?: number
}

/** The message types this bond sends through Plivo's `type` field. */
export type PlivoMessageType = 'sms' | 'mms'

/** HTTP method Plivo uses to call a status-callback URL (Plivo's default is `POST`). */
export type PlivoCallbackMethod = 'GET' | 'POST'

/**
 * Send options accepted by the Plivo provider: the core `SMSOptions` plus MMS
 * media and the callback method. `scheduledAt` is rejected — Plivo's Message
 * API has no scheduled send.
 */
export interface PlivoSMSOptions extends SMSOptions {
  /** Publicly reachable media URLs to attach. A non-empty list sends an MMS. */
  mediaUrls?: readonly string[]

  /** Message type. Defaults to `'mms'` when `mediaUrls` is non-empty, otherwise `'sms'`. */
  type?: PlivoMessageType

  /** Method Plivo uses for `callbackUrl` (Plivo defaults to `POST`). Ignored without `callbackUrl`. */
  callbackMethod?: PlivoCallbackMethod
}

/** One message of a Plivo bulk send: a core bulk message whose options may carry Plivo extras. */
export interface PlivoBulkSMSMessage extends BulkSMSMessage {
  /** Per-message send options, including Plivo's MMS fields. */
  options?: PlivoSMSOptions
}

/**
 * The Plivo provider: the core `SMSProvider` contract, with `send` and
 * `sendBulk` also accepting {@link PlivoSMSOptions}.
 */
export interface PlivoSMSProvider extends SMSProvider {
  /**
   * Sends one SMS or MMS through Plivo.
   *
   * @param to - Recipient phone number in E.164 format (one recipient only).
   * @param message - Message text.
   * @param options - Sender, callback and MMS options.
   * @returns The Plivo message UUID with status `'queued'`.
   */
  send(to: string, message: string, options?: PlivoSMSOptions): Promise<SMSResult>

  /**
   * Sends each message in turn; a failed message is counted, not thrown.
   *
   * @param messages - The messages to send.
   * @returns Per-message results and totals.
   */
  sendBulk(messages: readonly PlivoBulkSMSMessage[]): Promise<BulkSMSResult>

  /**
   * Looks up a message's delivery state.
   *
   * @param messageId - The Plivo message UUID returned by `send`.
   * @returns The normalized status; failed messages carry an `error` naming Plivo's state and error code.
   */
  getStatus(messageId: string): Promise<SMSStatus>
}

/**
 * Body of `POST /Account/{auth_id}/Message/`, with the REST API's own
 * snake_case field names.
 */
export interface PlivoSendMessageRequest {
  /** Sender number or sender ID. */
  src: string
  /** Recipient number. Plivo treats `<` as a multi-recipient delimiter, so this bond refuses it. */
  dst: string
  /** Message text. */
  text: string
  /** `sms` or `mms`. */
  type: PlivoMessageType
  /** Status-callback URL. */
  url?: string
  /** Status-callback HTTP method. */
  method?: PlivoCallbackMethod
  /** MMS media URLs. */
  media_urls?: string[]
}

/**
 * Message states Plivo reports in `message_state` (and in a status callback's
 * `Status`). `received` is an inbound message; `read` is a WhatsApp read receipt.
 */
export type PlivoMessageState =
  'queued' | 'sent' | 'delivered' | 'undelivered' | 'failed' | 'rejected' | 'received' | 'read'

/**
 * The fields this bond reads from `GET /Account/{auth_id}/Message/{message_uuid}/`.
 * Every field is optional because the wire is not trusted.
 */
export interface PlivoMessage {
  /** The message UUID. */
  message_uuid?: string
  /** Current state, e.g. `delivered` or `undelivered`. */
  message_state?: string
  /** Plivo's delivery error code (a numeric string), when the message failed. */
  error_code?: string
  /** When the message was sent or received — not a delivery time. */
  message_time?: string
  /** `sms` or `mms`. */
  message_type?: string
}

/**
 * Plivo's JSON error body (`{ api_id, error }`). `error` is usually a string;
 * an object-valued `error` is kept as its JSON text.
 */
export interface PlivoErrorBody {
  /** Plivo's request id, useful when contacting Plivo support. */
  api_id?: string
  /** Human-readable error. */
  error?: string
  /** Machine-readable error code, when the body carried one. */
  error_code?: string
}

/**
 * Request parameters of a Plivo webhook: a parsed form body (Express
 * `req.body` from `express.urlencoded()`), a GET query object, or a
 * `URLSearchParams` built from the raw body.
 */
export type PlivoWebhookParams =
  URLSearchParams | Readonly<Record<string, string | readonly string[] | undefined>>

/**
 * A request header value as Node and Express expose it. A header that was
 * sent more than once is ambiguous and is treated as missing.
 */
export type PlivoHeaderValue = string | readonly string[] | null | undefined
