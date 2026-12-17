/**
 * Amplitude HTTP client — thin `fetch` wrappers around the HTTP V2 API
 * (`POST /2/httpapi`), the Identify API (`POST /identify`) and the Group
 * Identify API (`POST /groupidentify`). No SDK.
 *
 * @module
 */

// Side-effect import: registers this bond's secret definitions so the
// runtime registry is populated even when transport.js is imported directly
// (not through the package barrel).
import './secrets.js'

import { trackBondFailure } from '@molecule/api-analytics'
import { configNotConfiguredError } from '@molecule/api-secrets'

import type {
  AmplitudeErrorBody,
  AmplitudeEvent,
  AmplitudeGroupIdentification,
  AmplitudeIdentification,
  AmplitudeOperation,
  AmplitudeRequestOptions,
  AmplitudeResolvedConfig,
  AmplitudeUploadOptions,
  AmplitudeUploadResult,
} from './types.js'

/** Amplitude's default (US data center) API origin. Override with `AMPLITUDE_BASE_URL`. */
export const AMPLITUDE_DEFAULT_BASE_URL = 'https://api2.amplitude.com'

/** Amplitude's EU data center API origin, for projects whose data lives in the EU. */
export const AMPLITUDE_EU_BASE_URL = 'https://api.eu.amplitude.com'

/** The path each operation posts to, below the API origin. */
export const AMPLITUDE_PATHS: Readonly<Record<AmplitudeOperation, string>> = {
  upload: '/2/httpapi',
  identify: '/identify',
  groupidentify: '/groupidentify',
}

/** The bond id `trackBondFailure` reports under. */
const BOND = 'analytics-amplitude'

const DEFAULT_TIMEOUT_MS = 10_000

/** Longest timer Node accepts; a longer `setTimeout` fires at once. */
const MAX_TIMER_MS = 2_147_483_647

/** The longest a `Retry-After` may hold a batch back. */
const MAX_RETRY_AFTER_MS = 60_000

/** The longest stretch of a non-JSON error body quoted in an error message. */
const MAX_RAW_BODY_IN_MESSAGE = 300

/** An endpoint path at the end of a configured base URL (a full endpoint URL was pasted). */
const ENDPOINT_SUFFIX = /\/(?:2\/httpapi|identify|groupidentify)$/

/**
 * A non-2xx response from Amplitude.
 *
 * `status` is the HTTP status, `code` is Amplitude's `error` text from the
 * body (e.g. `Invalid API key`) when there was one, and `body` is the parsed
 * error body (with per-event index lists for a 400 upload). Any copy of the
 * API key in the response is redacted. Deliberately NOT tagged with
 * `statusCode` / `errorKey`: Amplitude's status describes OUR request to
 * Amplitude (a 400 is a bad key or a malformed event), not the caller's
 * request to the app, so the API middleware must fall through to its generic
 * 500 rather than echo it.
 */
export class AmplitudeApiError extends Error {
  /** The endpoint that answered. */
  readonly operation: AmplitudeOperation
  /** HTTP status of the Amplitude response. */
  readonly status: number
  /** Amplitude's error text from the body, when present (API key redacted). */
  readonly code: string | undefined
  /** The parsed error body, when the response was a JSON object. */
  readonly body: AmplitudeErrorBody | undefined
  /** How long a `Retry-After` header asked to wait, in ms (capped at 60 s), or null. */
  readonly retryAfterMs: number | null

  /**
   * Builds the error from a non-2xx Amplitude response.
   * @param operation - The endpoint that answered.
   * @param status - HTTP status of the response.
   * @param body - The parsed error body, if the response was a JSON object.
   * @param rawBody - The response text, API key redacted (quoted when the body was not JSON).
   * @param retryAfter - The wait a `Retry-After` header asked for, in ms, or null.
   */
  constructor(
    operation: AmplitudeOperation,
    status: number,
    body: AmplitudeErrorBody | undefined,
    rawBody: string,
    retryAfter: number | null = null,
  ) {
    const detail =
      body?.error ?? (rawBody.trim().slice(0, MAX_RAW_BODY_IN_MESSAGE) || 'no response body')
    super(`Amplitude ${operation} request failed with ${status}: ${detail}`)
    this.name = 'AmplitudeApiError'
    this.operation = operation
    this.status = status
    this.code = body?.error
    this.body = body
    this.retryAfterMs = retryAfter
  }
}

/**
 * Whether a value is a non-null object (a JSON object on the wire).
 * @param value - The parsed value.
 * @returns `true` for an object.
 */
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * Parses a response body as JSON, tolerating an empty or non-JSON body.
 * @param text - The raw response text.
 * @returns The parsed value, or `undefined` when the body is empty or not JSON.
 */
const parseJson = (text: string): unknown => {
  if (!text) return undefined
  try {
    return JSON.parse(text)
  } catch (_error) {
    // Intentional: a non-JSON body (Identify's plain-text answers, an HTML
    // gateway page) is reported by the caller via the raw text.
    return undefined
  }
}

/**
 * Replaces every copy of the API key in a text (Amplitude echoes an invalid key back).
 * @param text - The text to clean.
 * @param apiKey - The key to hide.
 * @returns The text with the key replaced by `[redacted]`.
 */
const redact = (text: string, apiKey: string): string =>
  apiKey ? text.split(apiKey).join('[redacted]') : text

/**
 * Keeps the integer entries of a parsed index list.
 * @param value - The parsed value.
 * @returns The integers, or `undefined` when the value was not an array.
 */
const indexList = (value: unknown): number[] | undefined =>
  Array.isArray(value) ? value.filter((n): n is number => Number.isInteger(n)) : undefined

/**
 * Narrows a parsed `{ field: [indexes] }` map.
 * @param value - The parsed value.
 * @returns The map, or `undefined` when the value was not an object.
 */
const indexMap = (value: unknown): Record<string, number[]> | undefined => {
  if (!isRecord(value)) return undefined
  const out: Record<string, number[]> = {}
  for (const [field, list] of Object.entries(value)) {
    const indexes = indexList(list)
    if (indexes) out[field] = indexes
  }
  return out
}

/**
 * Narrows a parsed error response to the fields Amplitude documents.
 * @param parsed - The parsed response body.
 * @param apiKey - The API key, redacted from the error text.
 * @returns The error body, or `undefined` when the body was not a JSON object.
 */
const toErrorBody = (parsed: unknown, apiKey: string): AmplitudeErrorBody | undefined => {
  if (!isRecord(parsed)) return undefined
  const body: AmplitudeErrorBody = {}
  if (typeof parsed.code === 'number') body.code = parsed.code
  if (typeof parsed.error === 'string') body.error = redact(parsed.error, apiKey)
  if (typeof parsed.missing_field === 'string') body.missing_field = parsed.missing_field
  const invalid = indexMap(parsed.events_with_invalid_fields)
  if (invalid) body.events_with_invalid_fields = invalid
  const missing = indexMap(parsed.events_with_missing_fields)
  if (missing) body.events_with_missing_fields = missing
  const idLengths = indexMap(parsed.events_with_invalid_id_lengths)
  if (idLengths) body.events_with_invalid_id_lengths = idLengths
  const silenced = indexList(parsed.silenced_events)
  if (silenced) body.silenced_events = silenced
  const throttled = indexList(parsed.throttled_events)
  if (throttled) body.throttled_events = throttled
  return body
}

/**
 * Milliseconds a `Retry-After` header asks for (delta-seconds or an HTTP
 * date), capped at 60 s; null when absent or unreadable.
 *
 * @param header - The header value.
 * @returns The wait in ms, or null.
 */
export function retryAfterMs(header: string | null): number | null {
  if (!header) return null
  const trimmed = header.trim()
  const ms = /^\d+(\.\d+)?$/.test(trimmed)
    ? Number(trimmed) * 1000
    : Number.isFinite(Date.parse(trimmed))
      ? Date.parse(trimmed) - Date.now()
      : NaN
  if (!Number.isFinite(ms)) return null
  return Math.min(MAX_RETRY_AFTER_MS, Math.max(0, ms))
}

/**
 * JSON.stringify that survives what analytics callers pass in: Errors become
 * `{ name, message, stack }`, bigints become strings and cycles become
 * `"[Circular]"`.
 *
 * @param value - Any value.
 * @returns The JSON text, or null when it cannot be serialized.
 */
export function safeStringify(value: unknown): string | null {
  const seen = new WeakSet<object>()
  try {
    const json = JSON.stringify(value, (_key, v: unknown) => {
      if (typeof v === 'bigint') return v.toString()
      if (v instanceof Error) {
        const plain: Record<string, unknown> = { name: v.name, message: v.message, stack: v.stack }
        const cause = (v as { cause?: unknown }).cause
        if (cause !== undefined) plain.cause = cause
        return plain
      }
      if (v !== null && typeof v === 'object') {
        if (seen.has(v)) return '[Circular]'
        seen.add(v)
      }
      return v
    })
    return typeof json === 'string' ? json : null
  } catch (_error) {
    // A throwing toJSON or getter: the caller drops this item or rejects the request.
    return null
  }
}

/**
 * Serializes a request body part, refusing what JSON cannot carry.
 * @param value - The value to serialize.
 * @returns The JSON text.
 * @throws {TypeError} When the value cannot be serialized.
 */
const serialize = (value: unknown): string => {
  const json = safeStringify(value)
  if (json === null) {
    throw new TypeError('Amplitude request body could not be serialized to JSON')
  }
  return json
}

/**
 * Resolves the API origin: the override, else `$AMPLITUDE_BASE_URL`, else
 * {@link AMPLITUDE_DEFAULT_BASE_URL}. Trailing slashes and a pasted endpoint
 * path (`/2/httpapi`, `/identify`, `/groupidentify`) are trimmed.
 *
 * @param override - An explicit base URL (the `baseUrl` option).
 * @returns The origin without a trailing slash.
 * @throws {TypeError} When the value is not an http(s) URL.
 */
export function amplitudeBaseUrl(override?: string): string {
  const raw =
    override?.trim() || process.env.AMPLITUDE_BASE_URL?.trim() || AMPLITUDE_DEFAULT_BASE_URL
  const base = raw.replace(/\/+$/, '').replace(ENDPOINT_SUFFIX, '').replace(/\/+$/, '')
  let protocol = ''
  try {
    protocol = new URL(base).protocol
  } catch (_error) {
    // Reported below with the value and an example of a valid one.
  }
  if (protocol !== 'https:' && protocol !== 'http:') {
    throw new TypeError(
      `AMPLITUDE_BASE_URL must be an http(s) origin such as ${AMPLITUDE_DEFAULT_BASE_URL} or ${AMPLITUDE_EU_BASE_URL}; got "${raw}".`,
    )
  }
  return base
}

/**
 * Resolves the API key and origin from options and the environment. Called on
 * every request, never at import time, so values a secrets bond loads into
 * `process.env` after import are used.
 *
 * @param options - Explicit `apiKey` / `baseUrl`; each falls back to its env var.
 * @returns The key and origin.
 * @throws {Error} A `config.notConfigured` error (503) when no API key is set.
 * @throws {TypeError} When the base URL is not an http(s) URL.
 */
export function resolveAmplitudeConfig(
  options: Pick<AmplitudeRequestOptions, 'apiKey' | 'baseUrl'> = {},
): AmplitudeResolvedConfig {
  const apiKey = (options.apiKey ?? process.env.AMPLITUDE_API_KEY ?? '').trim()
  if (!apiKey) {
    // Tagged config-missing error → clean 503 + 'config.notConfigured'
    // instead of an opaque Amplitude 400 for a missing api_key.
    throw configNotConfiguredError('AMPLITUDE_API_KEY', 'Amplitude analytics')
  }
  return { apiKey, baseUrl: amplitudeBaseUrl(options.baseUrl) }
}

/** An encoded request body and its content type. */
interface EncodedBody {
  body: string
  contentType: string
}

/**
 * Encodes an Identify / Group Identify request: a form with `api_key` and a
 * JSON `identification` array.
 * @param apiKey - The project API key.
 * @param identification - The updates.
 * @returns The form body.
 */
const formBody = (apiKey: string, identification: unknown[]): EncodedBody => ({
  contentType: 'application/x-www-form-urlencoded',
  body: new URLSearchParams({
    api_key: apiKey,
    identification: serialize(identification),
  }).toString(),
})

/**
 * POSTs one request. Configuration is read here, on every call. Network
 * failures and non-2xx answers are reported through `trackBondFailure` before
 * they are thrown; an abort through `options.signal` is not reported.
 *
 * @param operation - The endpoint.
 * @param options - Key, origin, timeout, signal and fetch.
 * @param encode - Builds the body from the resolved API key.
 * @returns The response status and text.
 */
async function sendRequest(
  operation: AmplitudeOperation,
  options: AmplitudeRequestOptions,
  encode: (apiKey: string) => EncodedBody,
): Promise<{ status: number; text: string }> {
  const { apiKey, baseUrl } = resolveAmplitudeConfig(options)
  const { body, contentType } = encode(apiKey)
  const doFetch: typeof fetch = options.fetch ?? ((input, init) => fetch(input, init))
  const timeoutMs = Math.min(
    MAX_TIMER_MS,
    Math.max(
      100,
      Number.isFinite(options.timeoutMs) ? Number(options.timeoutMs) : DEFAULT_TIMEOUT_MS,
    ),
  )
  const external = options.signal
  const controller = new AbortController()
  const onExternalAbort = (): void => controller.abort(external?.reason)
  const timer = setTimeout(() => {
    controller.abort(
      new DOMException(
        `Amplitude ${operation} request timed out after ${timeoutMs} ms`,
        'TimeoutError',
      ),
    )
  }, timeoutMs)
  if (external?.aborted) onExternalAbort()
  else external?.addEventListener('abort', onExternalAbort, { once: true })

  let response: Response
  let text: string
  try {
    response = await doFetch(`${baseUrl}${AMPLITUDE_PATHS[operation]}`, {
      method: 'POST',
      // The API key rides in the body: never replay it to wherever a redirect points.
      redirect: 'error',
      headers: { 'Content-Type': contentType, Accept: '*/*' },
      body,
      signal: controller.signal,
    })
    text = await response.text()
  } catch (error) {
    // The caller's own abort (a shutdown deadline) is not a vendor failure.
    if (!external?.aborted) trackBondFailure({ bond: BOND, operation, error })
    throw error
  } finally {
    clearTimeout(timer)
    external?.removeEventListener('abort', onExternalAbort)
  }

  if (!response.ok) {
    const error = new AmplitudeApiError(
      operation,
      response.status,
      toErrorBody(parseJson(text), apiKey),
      redact(text, apiKey),
      retryAfterMs(response.headers.get('retry-after')),
    )
    // Only the status goes into telemetry: Amplitude's error text can echo the API key.
    trackBondFailure({
      bond: BOND,
      operation,
      error: { name: `AmplitudeHttp${response.status}` },
    })
    throw error
  }
  return { status: response.status, text }
}

/**
 * Sends events to the HTTP V2 API (`POST /2/httpapi`) in one request.
 * Amplitude ignores an event whose `insert_id` it already stored in the last
 * 7 days, so a retried batch is not counted twice. An empty list sends nothing.
 *
 * @param events - Up to 2000 events, 1 MB per request.
 * @param options - Key, origin, `minIdLength`, timeout, signal and fetch.
 * @returns Amplitude's upload summary.
 * @throws {Error} A `config.notConfigured` error when no API key is set.
 * @throws {AmplitudeApiError} When Amplitude answers with a non-2xx status.
 */
export async function uploadEvents(
  events: AmplitudeEvent[],
  options: AmplitudeUploadOptions = {},
): Promise<AmplitudeUploadResult> {
  if (events.length === 0) {
    return { code: 200, events_ingested: 0, payload_size_bytes: 0, server_upload_time: 0 }
  }
  const minIdLength = Number.isFinite(options.minIdLength)
    ? Math.max(1, Math.floor(Number(options.minIdLength)))
    : undefined
  const { status, text } = await sendRequest('upload', options, (apiKey) => ({
    contentType: 'application/json',
    body: serialize({
      api_key: apiKey,
      events,
      ...(minIdLength === undefined ? {} : { options: { min_id_length: minIdLength } }),
    }),
  }))
  const parsed = parseJson(text)
  const result = isRecord(parsed) ? parsed : {}
  return {
    code: typeof result.code === 'number' ? result.code : status,
    events_ingested:
      typeof result.events_ingested === 'number' ? result.events_ingested : events.length,
    payload_size_bytes:
      typeof result.payload_size_bytes === 'number' ? result.payload_size_bytes : 0,
    server_upload_time:
      typeof result.server_upload_time === 'number' ? result.server_upload_time : 0,
  }
}

/**
 * Updates user properties through the Identify API (`POST /identify`) in one
 * request. An empty list sends nothing.
 *
 * @param identifications - The user updates.
 * @param options - Key, origin, timeout, signal and fetch.
 * @returns Resolves once Amplitude accepted the updates.
 * @throws {Error} A `config.notConfigured` error when no API key is set.
 * @throws {AmplitudeApiError} When Amplitude answers with a non-2xx status.
 */
export async function identifyUsers(
  identifications: AmplitudeIdentification[],
  options: AmplitudeRequestOptions = {},
): Promise<void> {
  if (identifications.length === 0) return
  await sendRequest('identify', options, (apiKey) => formBody(apiKey, identifications))
}

/**
 * Updates group properties through the Group Identify API
 * (`POST /groupidentify`) in one request. Group properties need Amplitude's
 * Accounts add-on. An empty list sends nothing.
 *
 * @param identifications - The group updates.
 * @param options - Key, origin, timeout, signal and fetch.
 * @returns Resolves once Amplitude accepted the updates.
 * @throws {Error} A `config.notConfigured` error when no API key is set.
 * @throws {AmplitudeApiError} When Amplitude answers with a non-2xx status.
 */
export async function identifyGroups(
  identifications: AmplitudeGroupIdentification[],
  options: AmplitudeRequestOptions = {},
): Promise<void> {
  if (identifications.length === 0) return
  await sendRequest('groupidentify', options, (apiKey) => formBody(apiKey, identifications))
}
