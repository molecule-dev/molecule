/**
 * Deepgram HTTP client — a thin `fetch` wrapper with lazy configuration,
 * retries for rate limits and gateway errors, typed errors, and failure
 * telemetry. Internal: not exported from the package barrel.
 *
 * @module
 */

// Side-effect import: registers this bond's secret definitions so the
// runtime registry is populated even when http.js is imported directly
// (not through the package barrel).
import './secrets.js'

import { trackBondFailure } from '@molecule/api-analytics'
import { configNotConfiguredError } from '@molecule/api-secrets'

import { DEEPGRAM_DEFAULT_BASE_URL, DEEPGRAM_DEFAULT_MAX_RETRIES } from './constants.js'
import { DeepgramApiError } from './errors.js'
import type { DeepgramErrorBody, DeepgramSpeechConfig } from './types.js'

/** The bond id reported to `trackBondFailure`. */
export const BOND_ID = 'ai-speech-deepgram'

/** Responses worth retrying: rate limited, or a gateway in front of Deepgram failed. */
const RETRYABLE_STATUSES = new Set([429, 502, 503, 504])

/** First backoff step when the response carries no usable `Retry-After`. */
const BASE_RETRY_DELAY_MS = 1_000

/** Longest single wait between retries. */
const MAX_RETRY_DELAY_MS = 30_000

/** Longest raw (non-JSON) error body quoted in an error message. */
const MAX_RAW_DETAIL_LENGTH = 300

/** One request to the Deepgram API. */
export interface DeepgramRequest {
  /** Path below the base URL, with a leading slash (e.g. `'/listen'`). */
  path: string
  /** HTTP method. */
  method: 'GET' | 'POST'
  /** Query string parameters. */
  query?: URLSearchParams
  /** Extra headers (the `Authorization` header is added here). */
  headers?: Record<string, string>
  /** Request body. */
  body?: Uint8Array<ArrayBuffer> | string
  /** Optional advice appended to the error message for a given failure status. */
  hintForStatus?: (status: number) => string | undefined
}

/**
 * Whether a value is a non-null object (a JSON object on the wire).
 *
 * @param value - The value to check.
 * @returns `true` for a non-null object.
 */
export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null

/**
 * Resolves the API key on each call: explicit config first, then `DEEPGRAM_API_KEY`.
 *
 * @param config - Provider configuration.
 * @returns The API key.
 * @throws {Error} A `config.notConfigured` error (503) when no key is set.
 */
export function resolveApiKey(config: DeepgramSpeechConfig): string {
  const apiKey = config.apiKey || process.env.DEEPGRAM_API_KEY
  if (!apiKey) {
    // Tagged config-missing error → clean 503 + 'config.notConfigured'
    // instead of an opaque Deepgram 401 from an unauthenticated request.
    throw configNotConfiguredError('DEEPGRAM_API_KEY', 'Deepgram speech-to-text and text-to-speech')
  }
  return apiKey
}

/**
 * Resolves the base URL on each call: explicit config first, then
 * `DEEPGRAM_BASE_URL`, then the default — without a trailing slash.
 *
 * @param config - Provider configuration.
 * @returns The base URL.
 * @throws {TypeError} When the configured value is not an absolute http(s) URL.
 */
export function resolveBaseUrl(config: DeepgramSpeechConfig): string {
  const raw = (config.baseUrl || process.env.DEEPGRAM_BASE_URL || DEEPGRAM_DEFAULT_BASE_URL).trim()
  let url: URL
  try {
    url = new URL(raw)
  } catch (error) {
    // Reported as a configuration mistake with the offending value, rather
    // than letting fetch fail later with a generic "Invalid URL".
    throw new TypeError(
      `Deepgram base URL '${raw}' is not an absolute URL — set DEEPGRAM_BASE_URL like ${DEEPGRAM_DEFAULT_BASE_URL}`,
      { cause: error },
    )
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new TypeError(`Deepgram base URL '${raw}' must use http or https`)
  }
  return raw.replace(/\/+$/, '')
}

/**
 * Milliseconds to wait before retry number `attempt + 1`.
 *
 * @param retryAfter - The `Retry-After` header (seconds or an HTTP date), if any.
 * @param attempt - Zero-based index of the attempt that just failed.
 * @param now - Current time in ms (for HTTP-date values).
 * @returns The delay, capped at 30 s.
 */
export function retryDelayMs(retryAfter: string | null, attempt: number, now = Date.now()): number {
  if (retryAfter) {
    const seconds = Number(retryAfter)
    if (Number.isFinite(seconds)) {
      // A negative number is malformed; it falls through to backoff (Date.parse
      // would otherwise read '-4' as the year -4 and wait 0 ms).
      if (seconds >= 0) return Math.min(seconds * 1000, MAX_RETRY_DELAY_MS)
    } else {
      const at = Date.parse(retryAfter)
      if (Number.isFinite(at)) return Math.min(Math.max(at - now, 0), MAX_RETRY_DELAY_MS)
    }
  }
  return Math.min(BASE_RETRY_DELAY_MS * 2 ** attempt, MAX_RETRY_DELAY_MS)
}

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
    // Intentional: a non-JSON body (a gateway HTML page, plain text) is
    // reported by the caller through the raw text instead.
    return undefined
  }
}

/**
 * Narrows a parsed error response to Deepgram's error body shapes.
 *
 * @param parsed - The parsed response body.
 * @returns The error body, or `undefined` when the body was not a JSON object.
 */
const toErrorBody = (parsed: unknown): DeepgramErrorBody | undefined => {
  if (!isRecord(parsed)) return undefined
  const body: DeepgramErrorBody = {}
  for (const key of [
    'err_code',
    'err_msg',
    'category',
    'message',
    'details',
    'request_id',
  ] as const) {
    const value = parsed[key]
    if (typeof value === 'string') body[key] = value
  }
  return body
}

/**
 * Builds the error for a non-2xx Deepgram response.
 *
 * @param status - HTTP status.
 * @param text - Raw response text.
 * @param hint - Advice appended to the message, if any.
 * @returns The error to throw.
 */
const errorFromResponse = (
  status: number,
  text: string,
  hint: string | undefined,
): DeepgramApiError => {
  const body = toErrorBody(parseJson(text))
  const code = body?.err_code ?? body?.category
  const detail =
    body?.err_msg ??
    body?.message ??
    body?.details ??
    (text.trim().slice(0, MAX_RAW_DETAIL_LENGTH) || 'no response body')
  return new DeepgramApiError({
    status,
    code,
    body,
    message: `Deepgram API error ${status}${code ? ` (${code})` : ''}: ${detail}${hint ? ` — ${hint}` : ''}`,
  })
}

/**
 * Reads the low-level code (e.g. `ECONNREFUSED`) undici attaches as `cause`.
 *
 * @param error - The error `fetch` rejected with.
 * @returns The code, when present.
 */
const networkCodeOf = (error: unknown): string | undefined => {
  const cause = error instanceof Error ? error.cause : undefined
  return isRecord(cause) && typeof cause.code === 'string' ? cause.code : undefined
}

/**
 * Advice for a 404 when the base URL has lost its version path (a common
 * DEEPGRAM_BASE_URL mistake: `https://api.deepgram.com` instead of `.../v1`).
 *
 * @param baseUrl - The resolved base URL.
 * @returns The advice, or `undefined` when the path already names a version.
 */
const versionPathHint = (baseUrl: string): string | undefined =>
  /\/v\d+$/.test(new URL(baseUrl).pathname)
    ? undefined
    : `the base URL '${baseUrl}' has no version path; Deepgram's REST API lives under /v1 (e.g. ${DEEPGRAM_DEFAULT_BASE_URL})`

/**
 * Sends one request to Deepgram, retrying rate-limit and gateway responses.
 * The API key and base URL are read here, on every call.
 *
 * @param config - Provider configuration.
 * @param request - The request to send.
 * @returns The successful (2xx) response; its body is unread.
 * @throws {DeepgramApiError} For a non-2xx response (after retries) or a network failure.
 */
export async function deepgramFetch(
  config: DeepgramSpeechConfig,
  request: DeepgramRequest,
): Promise<Response> {
  const apiKey = resolveApiKey(config)
  const baseUrl = resolveBaseUrl(config)
  const query = request.query?.toString()
  const url = `${baseUrl}${request.path}${query ? `?${query}` : ''}`
  const maxRetries = config.maxRetries ?? DEEPGRAM_DEFAULT_MAX_RETRIES

  for (let attempt = 0; ; attempt++) {
    let response: Response
    try {
      response = await fetch(url, {
        method: request.method,
        // Never follow a redirect: it would carry the API key to another origin.
        redirect: 'error',
        headers: { ...request.headers, Authorization: `Token ${apiKey}` },
        body: request.body,
      })
    } catch (error) {
      const code = networkCodeOf(error)
      const reason = error instanceof Error ? error.message : String(error)
      throw new DeepgramApiError({
        status: 0,
        code,
        cause: error,
        message: `Deepgram request to ${new URL(baseUrl).host} failed before a response (${code ?? reason})`,
      })
    }

    if (response.ok) return response

    if (RETRYABLE_STATUSES.has(response.status) && attempt < maxRetries) {
      const delay = retryDelayMs(response.headers.get('retry-after'), attempt)
      // Release the connection held by the unread body before waiting.
      await response.body?.cancel().catch((_error) => undefined)
      await new Promise<void>((resolve) => setTimeout(resolve, delay))
      continue
    }

    // Best-effort body: if it cannot be read, the error still carries the status.
    const text = await response.text().catch((_error) => '')
    const hint =
      request.hintForStatus?.(response.status) ??
      (response.status === 404 ? versionPathHint(baseUrl) : undefined)
    throw errorFromResponse(response.status, text, hint)
  }
}

/**
 * Reads a successful response as JSON.
 *
 * @param response - A 2xx response.
 * @returns The parsed body.
 * @throws {DeepgramApiError} With code `INVALID_RESPONSE` when the body is not JSON.
 */
export async function readJson(response: Response): Promise<unknown> {
  const text = await response.text()
  const parsed = parseJson(text)
  if (parsed === undefined) {
    throw invalidResponse(response.status, 'the response body is not JSON')
  }
  return parsed
}

/**
 * Builds the error for a 2xx response that is not what Deepgram documents.
 *
 * @param status - HTTP status of the response.
 * @param what - What was wrong with it.
 * @returns The error to throw.
 */
export const invalidResponse = (status: number, what: string): DeepgramApiError =>
  new DeepgramApiError({
    status,
    code: 'INVALID_RESPONSE',
    message: `Deepgram returned an unexpected response (HTTP ${status}): ${what}`,
  })

/**
 * The class-stable failure name reported to telemetry.
 *
 * @param error - The vendor-boundary failure.
 * @returns E.g. `DeepgramHttp401`, `DeepgramNetworkError`, `DeepgramInvalidResponse`.
 */
const failureNameOf = (error: DeepgramApiError): string => {
  if (error.status >= 400) return `DeepgramHttp${error.status}`
  if (error.status === 0) return 'DeepgramNetworkError'
  return error.code === 'NO_SPEAKER_LABELS' ? 'DeepgramNoSpeakerLabels' : 'DeepgramInvalidResponse'
}

/**
 * Runs one provider operation, reporting a vendor-boundary failure
 * (`DeepgramApiError`) to `trackBondFailure` before rethrowing it. Local
 * failures — a missing key, invalid arguments — are thrown untracked.
 *
 * @param operation - Operation name (`'transcribe'`, `'synthesize'`, …).
 * @param run - The operation.
 * @returns What `run` returns.
 */
export async function withFailureTelemetry<T>(
  operation: string,
  run: () => Promise<T>,
): Promise<T> {
  try {
    return await run()
  } catch (error) {
    if (error instanceof DeepgramApiError) {
      trackBondFailure({
        bond: BOND_ID,
        operation,
        error: { name: failureNameOf(error) },
        ...(error.code ? { detail: error.code } : {}),
      })
    }
    throw error
  }
}
