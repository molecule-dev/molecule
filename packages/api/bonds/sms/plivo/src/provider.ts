/**
 * Plivo implementation of the molecule SMSProvider interface.
 *
 * Calls the Plivo Messaging REST API v1 with the runtime's global `fetch`
 * (HTTP Basic auth, `redirect: 'error'`) to provide SMS/MMS send, bulk send
 * and delivery status lookup conforming to `@molecule/api-sms`.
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
import type { BulkSMSResult, SMSResult, SMSStatus } from '@molecule/api-sms'

import type {
  PlivoErrorBody,
  PlivoMessage,
  PlivoSendMessageRequest,
  PlivoSMSConfig,
  PlivoSMSOptions,
  PlivoSMSProvider,
} from './types.js'

/** Plivo's REST API base URL (includes `/v1`). Override with `PLIVO_BASE_URL` or `config.baseUrl`. */
export const PLIVO_DEFAULT_BASE_URL = 'https://api.plivo.com/v1'

/** Default per-request timeout, in milliseconds. */
export const PLIVO_DEFAULT_TIMEOUT_MS = 30_000

/** Bond id reported to `trackBondFailure`. */
const BOND_ID = 'sms-plivo'

/** Longest slice of a non-JSON response body quoted in an error message. */
const MAX_RAW_BODY_IN_MESSAGE = 500

/** Error codes Plivo uses for "no error". */
const NO_ERROR_CODES = new Set(['', '0', '000'])

const logger = getLogger()

/** The vendor-facing operations this bond reports failures for. */
type PlivoOperation = 'send' | 'getStatus'

/**
 * A non-2xx (or unreadable 2xx) response from the Plivo API.
 *
 * `status` is the HTTP status, `code` is Plivo's `error_code` when the body
 * carried one (most REST errors carry only a human-readable `error`), and
 * `body` is the parsed error body. Deliberately NOT tagged with `statusCode` /
 * `errorKey`: Plivo's status describes OUR request to Plivo (a 401 is a bad
 * Auth ID/Token), not the caller's request to the app, so the API middleware
 * must fall through to its generic 500 rather than echo it.
 */
export class PlivoApiError extends Error {
  /** HTTP status of the Plivo response. */
  readonly status: number
  /** Plivo's `error_code` from the body, when present. */
  readonly code: string | undefined
  /** The parsed error body, when the response was a JSON object. */
  readonly body: PlivoErrorBody | undefined

  /**
   * Builds the error from a Plivo response.
   *
   * @param status - HTTP status of the response.
   * @param body - The parsed error body, if the response was a JSON object.
   * @param rawBody - The raw response text (quoted when the body had no `error`).
   * @param reason - Overrides the detail, for a 2xx response this bond could not use.
   */
  constructor(status: number, body: PlivoErrorBody | undefined, rawBody: string, reason?: string) {
    const detail =
      reason ??
      body?.error ??
      (rawBody.trim().slice(0, MAX_RAW_BODY_IN_MESSAGE) || 'no response body')
    super(`Plivo API error ${status}${body?.error_code ? ` (${body.error_code})` : ''}: ${detail}`)
    this.name = 'PlivoApiError'
    this.status = status
    this.code = body?.error_code
    this.body = body
  }
}

/**
 * Whether a value is a non-null, non-array object (a JSON object on the wire).
 *
 * @param value - The parsed value.
 * @returns `true` for a plain object.
 */
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * Parses a response body as JSON, tolerating an empty or non-JSON body.
 *
 * @param text - The raw response text.
 * @returns The parsed value, or `undefined` when the body is empty or not JSON.
 */
const parseJson = (text: string): unknown => {
  if (!text) return undefined
  try {
    return JSON.parse(text)
  } catch (_error) {
    // Intentional: a non-JSON body (an HTML gateway page, plain text) is
    // reported by the caller via the raw text, so there is nothing to log here.
    return undefined
  }
}

/**
 * Reads a string-or-number field as a string.
 *
 * @param value - The raw field.
 * @returns The string form, or `undefined` for any other type.
 */
const stringField = (value: unknown): string | undefined =>
  typeof value === 'string' ? value : typeof value === 'number' ? String(value) : undefined

/**
 * Narrows a parsed error response to Plivo's `{ api_id, error }` shape.
 *
 * @param parsed - The parsed response body.
 * @returns The error body, or `undefined` when the body was not a JSON object.
 */
const toErrorBody = (parsed: unknown): PlivoErrorBody | undefined => {
  if (!isRecord(parsed)) return undefined
  const body: PlivoErrorBody = {}
  if (typeof parsed.api_id === 'string') body.api_id = parsed.api_id
  if (typeof parsed.error === 'string') {
    body.error = parsed.error
  } else if (typeof parsed.error === 'object' && parsed.error !== null) {
    body.error = JSON.stringify(parsed.error)
  }
  const code = stringField(parsed.error_code)
  if (code) body.error_code = code
  return body
}

/**
 * Narrows a parsed `GET Message` response to the fields this bond reads.
 *
 * @param parsed - The parsed response body (a JSON object).
 * @returns The message fields that had the expected types.
 */
const toPlivoMessage = (parsed: Record<string, unknown>): PlivoMessage => {
  const message: PlivoMessage = {}
  if (typeof parsed.message_uuid === 'string') message.message_uuid = parsed.message_uuid
  if (typeof parsed.message_state === 'string') message.message_state = parsed.message_state
  const code = stringField(parsed.error_code)
  if (code !== undefined) message.error_code = code
  if (typeof parsed.message_time === 'string') message.message_time = parsed.message_time
  if (typeof parsed.message_type === 'string') message.message_type = parsed.message_type
  return message
}

/**
 * Maps a Plivo `message_state` (or a status callback's `Status`) to the core
 * SMS status. Unknown states read as `'queued'` so a poller keeps polling.
 *
 * @param state - The state string Plivo reported.
 * @returns The normalized molecule SMS status.
 */
export function normalizePlivoMessageState(state: string | undefined): SMSStatus['status'] {
  switch (state?.toLowerCase()) {
    case 'queued':
      return 'queued'
    case 'sent':
      return 'sent'
    // 'received' is an inbound message that reached your Plivo number;
    // 'read' (WhatsApp read receipt) implies delivery.
    case 'delivered':
    case 'received':
    case 'read':
      return 'delivered'
    // All three are terminal: the message will never be delivered.
    case 'undelivered':
    case 'failed':
    case 'rejected':
      return 'failed'
    default:
      return 'queued'
  }
}

/**
 * Describes a failed message for `SMSStatus.error`.
 *
 * @param state - Plivo's `message_state`.
 * @param errorCode - Plivo's `error_code`, if any.
 * @returns e.g. `Plivo message undelivered (error code 30)`.
 */
const describeFailure = (state: string | undefined, errorCode: string | undefined): string => {
  const code = errorCode?.trim() ?? ''
  return `Plivo message ${state ?? 'failed'}${NO_ERROR_CODES.has(code) ? '' : ` (error code ${code})`}`
}

/**
 * The class-stable failure name reported to `trackBondFailure`.
 *
 * @param error - The thrown value.
 * @returns `PlivoHttp<status>`, `PlivoTimeout` or `PlivoNetworkError`.
 */
const failureName = (error: unknown): string => {
  if (error instanceof PlivoApiError) return `PlivoHttp${error.status}`
  if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
    return 'PlivoTimeout'
  }
  return 'PlivoNetworkError'
}

/** Credentials resolved for one call. */
interface PlivoCredentials {
  authId: string
  authToken: string
}

/** One HTTP call to Plivo. */
interface PlivoRequest<T> {
  operation: PlivoOperation
  method: 'GET' | 'POST'
  /** Path below `/Account/{auth_id}`, starting with `/`. */
  path: string
  body?: PlivoSendMessageRequest
  /** Reads a 2xx response; throws a `PlivoApiError` for one it cannot use. */
  read: (parsed: unknown, status: number, text: string) => T
}

/**
 * Creates a Plivo-backed {@link PlivoSMSProvider}.
 *
 * Nothing is read or validated here: credentials, the sender and the base URL
 * are resolved on EACH call (explicit config first, then `PLIVO_*` env vars),
 * so `setProvider(createProvider())` always succeeds at startup and a missing
 * secret throws the tagged config-missing error (clean 503) on the first send.
 *
 * @param config - Optional explicit configuration; omitted fields fall back to env vars.
 * @returns A `PlivoSMSProvider` backed by Plivo's REST API.
 * @throws {TypeError} When `config.timeoutMs` is not a positive number.
 */
export function createProvider(config: PlivoSMSConfig = {}): PlivoSMSProvider {
  const timeoutMs = config.timeoutMs ?? PLIVO_DEFAULT_TIMEOUT_MS
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new TypeError('Plivo config.timeoutMs must be a positive number of milliseconds.')
  }

  /**
   * Resolves the Auth ID and Auth Token for one call.
   *
   * @returns The credentials.
   * @throws {Error} A tagged config-missing error naming the absent secret.
   */
  function resolveCredentials(): PlivoCredentials {
    const authId = config.authId || process.env.PLIVO_AUTH_ID
    if (!authId) throw configNotConfiguredError('PLIVO_AUTH_ID', 'SMS')
    const authToken = config.authToken || process.env.PLIVO_AUTH_TOKEN
    if (!authToken) throw configNotConfiguredError('PLIVO_AUTH_TOKEN', 'SMS')
    return { authId, authToken }
  }

  /**
   * Resolves the API base URL for one call, without a trailing slash.
   *
   * @returns The base URL.
   */
  function resolveBaseUrl(): string {
    return (config.baseUrl || process.env.PLIVO_BASE_URL || PLIVO_DEFAULT_BASE_URL).replace(
      /\/+$/,
      '',
    )
  }

  /**
   * Sends one request to Plivo. Every vendor HTTP error, unusable 2xx and
   * network failure is reported to `trackBondFailure` before it is rethrown.
   *
   * @param credentials - The resolved credentials.
   * @param request - The call to make.
   * @returns What `request.read` made of the 2xx response.
   */
  async function callPlivo<T>(credentials: PlivoCredentials, request: PlivoRequest<T>): Promise<T> {
    const { authId, authToken } = credentials
    const url = `${resolveBaseUrl()}/Account/${encodeURIComponent(authId)}${request.path}`
    const headers: Record<string, string> = {
      Authorization: `Basic ${Buffer.from(`${authId}:${authToken}`, 'utf8').toString('base64')}`,
      Accept: 'application/json',
    }
    if (request.body) headers['Content-Type'] = 'application/json'
    try {
      const response = await fetch(url, {
        method: request.method,
        redirect: 'error',
        headers,
        body: request.body ? JSON.stringify(request.body) : undefined,
        signal: AbortSignal.timeout(timeoutMs),
      })
      const text = await response.text()
      const parsed = parseJson(text)
      if (!response.ok) {
        throw new PlivoApiError(response.status, toErrorBody(parsed), text)
      }
      return request.read(parsed, response.status, text)
    } catch (error) {
      trackBondFailure({
        bond: BOND_ID,
        operation: request.operation,
        error: { name: failureName(error) },
        ...(error instanceof PlivoApiError && error.code
          ? { detail: `error_code ${error.code}` }
          : {}),
      })
      throw error
    }
  }

  const provider: PlivoSMSProvider = {
    async send(to: string, message: string, options?: PlivoSMSOptions): Promise<SMSResult> {
      if (options?.scheduledAt) {
        throw new TypeError(
          "Plivo's Message API has no scheduled send: options.scheduledAt is not supported. Delay the send with a job scheduler instead.",
        )
      }
      if (!to.trim()) {
        throw new TypeError('Plivo send needs a recipient phone number.')
      }
      // Plivo reads '<' in dst as a recipient delimiter: '+1555<+1666' would
      // text a second number the caller never meant to (or was allowed to).
      if (to.includes('<')) {
        throw new TypeError(
          "Plivo send takes ONE recipient: '<' is not allowed in the phone number. Use sendBulk() for several recipients.",
        )
      }
      const mediaUrls = options?.mediaUrls ?? []
      const type = options?.type ?? (mediaUrls.length > 0 ? 'mms' : 'sms')
      if (type === 'sms' && mediaUrls.length > 0) {
        throw new TypeError("Plivo options.mediaUrls needs type 'mms' (or leave type unset).")
      }

      const credentials = resolveCredentials()
      const src = options?.from || config.defaultFrom || process.env.PLIVO_FROM_NUMBER
      if (!src) throw configNotConfiguredError('PLIVO_FROM_NUMBER', 'SMS')

      const body: PlivoSendMessageRequest = { src, dst: to, text: message, type }
      if (mediaUrls.length > 0) body.media_urls = [...mediaUrls]
      if (options?.callbackUrl) {
        body.url = options.callbackUrl
        if (options.callbackMethod) body.method = options.callbackMethod
      }

      const id = await callPlivo(credentials, {
        operation: 'send',
        method: 'POST',
        path: '/Message/',
        body,
        read: (parsed, status, text) => {
          const uuids = isRecord(parsed) ? parsed.message_uuid : undefined
          const first = Array.isArray(uuids) ? uuids[0] : undefined
          if (typeof first !== 'string' || !first) {
            throw new PlivoApiError(
              status,
              toErrorBody(parsed),
              text,
              'the response carried no message_uuid',
            )
          }
          return first
        },
      })

      // Plivo answers 202 Accepted: the message is queued, not yet sent.
      return { id, status: 'queued', to }
    },

    async sendBulk(messages): Promise<BulkSMSResult> {
      const results: SMSResult[] = []
      let successful = 0
      let failed = 0

      for (const [index, msg] of messages.entries()) {
        try {
          const result = await provider.send(msg.to, msg.message, msg.options)
          results.push(result)
          successful += 1
        } catch (error) {
          // The recipient's number is left out of the log on purpose (PII).
          logger.warn('Plivo SMS send failed for one bulk message', { index, error })
          results.push({ id: '', status: 'failed', to: msg.to })
          failed += 1
        }
      }

      return { results, total: messages.length, successful, failed }
    },

    async getStatus(messageId: string): Promise<SMSStatus> {
      // The id becomes a URL path segment: an empty or dot segment would
      // address a different Plivo resource.
      if (!messageId || messageId === '.' || messageId === '..') {
        throw new TypeError('Plivo getStatus needs the message UUID returned by send().')
      }
      const credentials = resolveCredentials()

      const message = await callPlivo(credentials, {
        operation: 'getStatus',
        method: 'GET',
        path: `/Message/${encodeURIComponent(messageId)}/`,
        read: (parsed, status, text) => {
          if (!isRecord(parsed)) {
            throw new PlivoApiError(
              status,
              undefined,
              text,
              'the response was not a message object',
            )
          }
          return toPlivoMessage(parsed)
        },
      })

      const status = normalizePlivoMessageState(message.message_state)
      const result: SMSStatus = { id: message.message_uuid || messageId, status }
      // Plivo's message object has no delivery timestamp (`message_time` is
      // when it was sent), so `deliveredAt` is never set.
      if (status === 'failed') {
        result.error = describeFailure(message.message_state, message.error_code)
      }
      return result
    },
  }

  return provider
}

/**
 * The default Plivo provider, configured entirely from `PLIVO_*` env vars read
 * on each call. Bond it with `setProvider(provider)` from `@molecule/api-sms`.
 */
export const provider: PlivoSMSProvider = createProvider()
