/**
 * Telnyx implementation of the molecule SMSProvider interface.
 *
 * Calls the Telnyx Messaging REST API v2 with the runtime's global `fetch`
 * to provide SMS/MMS send, bulk send and delivery status lookup conforming
 * to `@molecule/api-sms`.
 *
 * @module
 */

// Side-effect import: registers this bond's secret definitions so the
// runtime registry is populated even when provider.js is imported directly
// (not through the package barrel).
import './secrets.js'

import { trackBondFailure } from '@molecule/api-analytics'
import { getLogger } from '@molecule/api-bond'
import { configNotConfiguredError } from '@molecule/api-secrets'
import type { BulkSMSResult, SMSResult } from '@molecule/api-sms'

import {
  formatTelnyxErrors,
  isRecord,
  normalizeTelnyxStatus,
  parseJson,
  toErrorBody,
  toSMSStatus,
  toTelnyxMessage,
} from './message.js'
import type {
  TelnyxErrorBody,
  TelnyxMessage,
  TelnyxSendMessageRequest,
  TelnyxSMSConfig,
  TelnyxSMSOptions,
  TelnyxSMSProvider,
} from './types.js'

/** Telnyx's Messaging API base URL (includes `/v2`). Override with `TELNYX_BASE_URL`. */
export const TELNYX_DEFAULT_BASE_URL = 'https://api.telnyx.com/v2'

/** Default per-request timeout, in milliseconds. */
export const TELNYX_DEFAULT_TIMEOUT_MS = 30_000

/** Bond id reported to `trackBondFailure`. */
const BOND_ID = 'sms-telnyx'

/** Longest slice of a non-JSON response body quoted in an error message. */
const MAX_RAW_BODY_IN_MESSAGE = 500

/** A sender containing a letter is an alphanumeric sender ID, which Telnyx sends through a messaging profile. */
const ALPHANUMERIC_SENDER = /[A-Za-z]/

const logger = getLogger()

/** The vendor-facing operations this bond reports failures for. */
type TelnyxOperation = 'send' | 'getStatus'

/**
 * A non-2xx (or unreadable 2xx) response from the Telnyx API.
 *
 * `status` is the HTTP status, `code` is the first Telnyx error code (e.g.
 * `"10009"` for a bad API key, `"40310"` for an invalid `to`) when the body
 * carried one, and `body` is the parsed error body. Deliberately NOT tagged
 * with `statusCode` / `errorKey`: Telnyx's status describes OUR request to
 * Telnyx (a 401 is a bad key, a 422 an unusable number), not the caller's
 * request to the app, so the API middleware must fall through to its generic
 * 500 rather than echo it.
 */
export class TelnyxApiError extends Error {
  /** HTTP status of the Telnyx response. */
  readonly status: number
  /** First Telnyx error code from the body, when present. */
  readonly code: string | undefined
  /** The parsed error body, when the response carried an `errors` array. */
  readonly body: TelnyxErrorBody | undefined

  /**
   * Builds the error from a Telnyx response.
   *
   * @param status - HTTP status of the response.
   * @param body - The parsed error body, if the response carried one.
   * @param rawBody - The raw response text (quoted when the body had no errors).
   * @param reason - Overrides the message detail (used for an unreadable 2xx body).
   */
  constructor(status: number, body: TelnyxErrorBody | undefined, rawBody: string, reason?: string) {
    const detail =
      reason ??
      (formatTelnyxErrors(body?.errors ?? []) ||
        rawBody.trim().slice(0, MAX_RAW_BODY_IN_MESSAGE) ||
        'no response body')
    super(`Telnyx API error ${status}: ${detail}`)
    this.name = 'TelnyxApiError'
    this.status = status
    this.code = body?.errors[0]?.code
    this.body = body
  }
}

/**
 * Whether an error is the tagged config-missing error from `@molecule/api-secrets`.
 *
 * @param error - The caught value.
 * @returns `true` for a `config.notConfigured` error.
 */
const isConfigError = (error: unknown): boolean =>
  isRecord(error) && error.errorKey === 'config.notConfigured'

/**
 * Reports a Telnyx HTTP failure to `trackBondFailure`. Only the HTTP status
 * (in the error name) and the Telnyx error code travel: Telnyx error details
 * can quote the recipient's number, which must not reach telemetry.
 *
 * @param operation - The failed operation.
 * @param error - The Telnyx API error.
 */
const trackApiError = (operation: TelnyxOperation, error: TelnyxApiError): void => {
  const name =
    error.status >= 200 && error.status < 300
      ? 'TelnyxMalformedResponse'
      : `TelnyxHttp${error.status}`
  trackBondFailure({
    bond: BOND_ID,
    operation,
    error: { name },
    ...(error.code ? { detail: `telnyx code ${error.code}` } : {}),
  })
}

/**
 * Describes a thrown value for an error message.
 *
 * @param error - The thrown value.
 * @returns Its message, or its string form.
 */
const describe = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

/**
 * Creates a Telnyx-backed SMS provider.
 *
 * Nothing is validated or read from the environment here, so
 * `setProvider(createProvider())` always succeeds — an app that selected
 * Telnyx before filling in secrets still boots. `TELNYX_*` variables are read
 * on EVERY call, so a secret resolved after startup is used on the next send;
 * a missing API key or sender throws the tagged `config.notConfigured` error
 * (HTTP 503) on first use.
 *
 * @param config - Optional explicit settings; omitted fields fall back to `TELNYX_*` env vars.
 * @returns An `SMSProvider` backed by Telnyx.
 * @throws {RangeError} When `config.timeoutMs` is not a positive finite number.
 */
export function createProvider(config: TelnyxSMSConfig = {}): TelnyxSMSProvider {
  const timeoutMs = config.timeoutMs ?? TELNYX_DEFAULT_TIMEOUT_MS
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new RangeError('Telnyx config.timeoutMs must be a positive number of milliseconds.')
  }

  /**
   * Resolves the API key from config, then the environment.
   *
   * @returns The API key.
   */
  const resolveApiKey = (): string => {
    const apiKey = config.apiKey || process.env.TELNYX_API_KEY
    if (!apiKey) {
      // Tagged config-missing error → clean 503 + 'config.notConfigured'
      // instead of an opaque Telnyx 401 from an unauthenticated request.
      throw configNotConfiguredError('TELNYX_API_KEY', 'SMS sending')
    }
    return apiKey
  }

  /**
   * Resolves the base URL from config, then the environment, then the default.
   *
   * @returns The base URL without a trailing slash.
   */
  const resolveBaseUrl = (): string =>
    (config.baseUrl || process.env.TELNYX_BASE_URL || TELNYX_DEFAULT_BASE_URL).replace(/\/+$/, '')

  /**
   * Resolves the sender fields. `messaging_profile_id` is sent when the call
   * names one, when there is no `from` (number-pool sending), or when `from`
   * is an alphanumeric sender ID — the cases Telnyx requires it for.
   *
   * @param options - The send options.
   * @returns The `from` / `messaging_profile_id` request fields.
   */
  const resolveSender = (
    options: TelnyxSMSOptions,
  ): Pick<TelnyxSendMessageRequest, 'from' | 'messaging_profile_id'> => {
    const from = options.from || config.defaultFrom || process.env.TELNYX_FROM_NUMBER
    const profileId =
      options.messagingProfileId ||
      config.messagingProfileId ||
      process.env.TELNYX_MESSAGING_PROFILE_ID
    if (!from && !profileId) {
      throw configNotConfiguredError('TELNYX_FROM_NUMBER', 'SMS sending')
    }
    const sender: Pick<TelnyxSendMessageRequest, 'from' | 'messaging_profile_id'> = {}
    if (from) sender.from = from
    if (
      profileId &&
      (Boolean(options.messagingProfileId) || !from || ALPHANUMERIC_SENDER.test(from))
    ) {
      sender.messaging_profile_id = profileId
    }
    return sender
  }

  /**
   * Performs one Telnyx request and returns the message record it answers
   * with. Vendor HTTP errors and network failures are reported to
   * `trackBondFailure` before they are thrown.
   *
   * @param operation - The operation, for telemetry and messages.
   * @param method - The HTTP method.
   * @param path - The path below the base URL.
   * @param apiKey - The API key.
   * @param body - The JSON body, for a POST.
   * @returns The message record from the response's `data`.
   */
  const request = async (
    operation: TelnyxOperation,
    method: 'GET' | 'POST',
    path: string,
    apiKey: string,
    body?: TelnyxSendMessageRequest,
  ): Promise<TelnyxMessage> => {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${apiKey}`,
      Accept: 'application/json',
    }
    if (body) headers['Content-Type'] = 'application/json'

    let response: Response
    let text: string
    try {
      response = await fetch(`${resolveBaseUrl()}${path}`, {
        method,
        // A redirect would forward the bearer token to another host.
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
        headers,
        ...(body ? { body: JSON.stringify(body) } : {}),
      })
      text = await response.text()
    } catch (error) {
      trackBondFailure({ bond: BOND_ID, operation, error })
      throw new Error(`Telnyx ${operation} request failed: ${describe(error)}`, { cause: error })
    }

    const parsed = parseJson(text)
    if (!response.ok) {
      const apiError = new TelnyxApiError(response.status, toErrorBody(parsed), text)
      trackApiError(operation, apiError)
      throw apiError
    }

    const message = isRecord(parsed) ? toTelnyxMessage(parsed.data) : undefined
    if (!message) {
      const apiError = new TelnyxApiError(
        response.status,
        undefined,
        text,
        'the response carried no message record',
      )
      trackApiError(operation, apiError)
      throw apiError
    }
    return message
  }

  const provider: TelnyxSMSProvider = {
    async send(to, message, options = {}): Promise<SMSResult> {
      if (typeof to !== 'string' || !to.trim()) {
        throw new TypeError(
          'Telnyx send() needs a recipient phone number in E.164 format, e.g. "+15551234567".',
        )
      }
      const mediaUrls = options.mediaUrls ?? []
      if (!message && mediaUrls.length === 0) {
        throw new TypeError(
          'Telnyx send() needs a non-empty message body, or options.mediaUrls for an MMS.',
        )
      }
      const { scheduledAt } = options
      if (scheduledAt && Number.isNaN(scheduledAt.getTime())) {
        throw new TypeError('Telnyx send() received an invalid options.scheduledAt Date.')
      }

      const apiKey = resolveApiKey()
      const payload: TelnyxSendMessageRequest = { to, ...resolveSender(options) }
      if (message) payload.text = message
      if (mediaUrls.length > 0) payload.media_urls = mediaUrls
      if (options.subject) payload.subject = options.subject
      if (options.callbackUrl) payload.webhook_url = options.callbackUrl
      if (options.webhookFailoverUrl) payload.webhook_failover_url = options.webhookFailoverUrl
      if (options.useProfileWebhooks !== undefined) {
        payload.use_profile_webhooks = options.useProfileWebhooks
      }
      if (scheduledAt) payload.send_at = scheduledAt.toISOString()

      const record = await request(
        'send',
        'POST',
        scheduledAt ? '/messages/schedule' : '/messages',
        apiKey,
        payload,
      )
      const recipient = record.to[0]
      return {
        id: record.id,
        status: normalizeTelnyxStatus(recipient?.status),
        to: recipient?.phone_number ?? to,
      }
    },

    async sendBulk(messages): Promise<BulkSMSResult> {
      const results: SMSResult[] = []
      let successful = 0
      let failed = 0

      for (const [index, msg] of messages.entries()) {
        try {
          const result = await provider.send(msg.to, msg.message, msg.options)
          results.push(result)
          if (result.status === 'failed') {
            failed += 1
          } else {
            successful += 1
          }
        } catch (error) {
          // A missing secret fails every message the same way: surface the
          // actionable 503 instead of reporting N quiet per-recipient failures.
          if (isConfigError(error)) throw error
          logger.warn('Telnyx SMS send failed for one bulk recipient', { index, error })
          results.push({ id: '', status: 'failed', to: msg.to })
          failed += 1
        }
      }

      return { results, total: messages.length, successful, failed }
    },

    async getStatus(messageId) {
      if (typeof messageId !== 'string' || !messageId.trim()) {
        throw new TypeError('Telnyx getStatus() needs the message id that send() returned.')
      }
      const apiKey = resolveApiKey()
      const record = await request(
        'getStatus',
        'GET',
        `/messages/${encodeURIComponent(messageId)}`,
        apiKey,
      )
      return toSMSStatus(record)
    },
  }

  return provider
}
