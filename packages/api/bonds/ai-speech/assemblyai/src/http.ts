/**
 * AssemblyAI HTTP client — a thin `fetch` wrapper with lazy configuration, a
 * per-call deadline, retries for rate limits and unavailability, and typed
 * errors. Internal: not exported from the package barrel.
 *
 * @module
 */

// Side-effect import: registers this bond's secret definitions so the
// runtime registry is populated even when http.js is imported directly
// (not through the package barrel).
import './secrets.js'

import { configNotConfiguredError } from '@molecule/api-secrets'

import {
  ASSEMBLYAI_DEFAULT_BASE_URL,
  ASSEMBLYAI_DEFAULT_MAX_RETRIES,
  ASSEMBLYAI_DEFAULT_TIMEOUT_MS,
} from './constants.js'
import { AssemblyAIApiError } from './errors.js'
import type { AssemblyAIErrorBody, AssemblyAISpeechConfig } from './types.js'

/** Statuses that mean AssemblyAI did not process the request — safe to retry for any method. */
const RETRYABLE_STATUSES = new Set([429, 503])

/** Gateway failures — retried for idempotent GETs only, since a POST may already have taken effect. */
const RETRYABLE_GET_STATUSES = new Set([502, 504])

/** First backoff step when the response carries no usable `Retry-After`. */
const BASE_RETRY_DELAY_MS = 1_000

/** Longest single wait between retries. */
const MAX_RETRY_DELAY_MS = 30_000

/** Longest raw (non-JSON) error body quoted in an error message. */
const MAX_RAW_DETAIL_LENGTH = 300

/** Resolved settings for one provider call (one transcribe/translate/diarize). */
export interface AssemblyAICall {
  /** The API key sent in the `Authorization` header. */
  apiKey: string
  /** The base URL without a trailing slash. */
  baseUrl: string
  /** Epoch milliseconds after which the call gives up. */
  deadline: number
  /** Aborts in-flight requests once the call's time is up. */
  signal: AbortSignal
  /** Retries allowed per request for retryable statuses. */
  maxRetries: number
}

/** One request to the AssemblyAI API. */
export interface AssemblyAIRequest {
  /** HTTP method. */
  method: 'GET' | 'POST'
  /** Path below the base URL, with a leading slash (e.g. `'/upload'`). */
  path: string
  /** The request with ids replaced by placeholders (e.g. `'GET /transcript/{id}'`), for messages. */
  route: string
  /** JSON body (sent as `application/json`). */
  json?: unknown
  /** Binary body (sent as `application/octet-stream`). */
  binary?: Uint8Array<ArrayBuffer>
}

/** A successful AssemblyAI response, read in full. */
export interface AssemblyAIResponse {
  /** HTTP status. */
  status: number
  /** The raw response body. */
  text: string
}

/** A successful AssemblyAI response parsed as JSON. */
export interface AssemblyAIJsonResponse {
  /** HTTP status. */
  status: number
  /** The parsed JSON body. */
  data: unknown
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
 * Resolves the API key on each call: explicit config first, then `ASSEMBLYAI_API_KEY`.
 *
 * @param config - Provider configuration.
 * @returns The API key.
 * @throws {Error} A `config.notConfigured` error (503) when no key is set.
 */
export function resolveApiKey(config: AssemblyAISpeechConfig): string {
  const apiKey = config.apiKey || process.env.ASSEMBLYAI_API_KEY
  if (!apiKey) {
    // Tagged config-missing error → clean 503 + 'config.notConfigured'
    // instead of an opaque AssemblyAI 401 from an unauthenticated request.
    throw configNotConfiguredError('ASSEMBLYAI_API_KEY', 'AssemblyAI speech-to-text')
  }
  return apiKey
}

/**
 * Resolves the base URL on each call: explicit config first, then
 * `ASSEMBLYAI_BASE_URL`, then the default — without a trailing slash.
 *
 * @param config - Provider configuration.
 * @returns The base URL.
 * @throws {TypeError} When the configured value is not an absolute http(s) URL.
 */
export function resolveBaseUrl(config: AssemblyAISpeechConfig): string {
  const raw = (
    config.baseUrl ||
    process.env.ASSEMBLYAI_BASE_URL ||
    ASSEMBLYAI_DEFAULT_BASE_URL
  ).trim()
  let url: URL
  try {
    url = new URL(raw)
  } catch (error) {
    // Reported as a configuration mistake naming the offending value, rather
    // than letting fetch fail later with a generic "Invalid URL".
    throw new TypeError(
      `AssemblyAI base URL '${raw}' is not an absolute URL — set ASSEMBLYAI_BASE_URL like ${ASSEMBLYAI_DEFAULT_BASE_URL}`,
      { cause: error },
    )
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new TypeError(`AssemblyAI base URL '${raw}' must use http or https`)
  }
  return raw.replace(/\/+$/, '')
}

/**
 * Resolves the settings for one provider call. Reads the environment now —
 * at call time, never at import time.
 *
 * @param config - Provider configuration.
 * @returns The call settings, with its deadline starting now.
 * @throws {Error} A `config.notConfigured` error when no API key is set.
 * @throws {TypeError} When the base URL is invalid.
 */
export function openCall(config: AssemblyAISpeechConfig): AssemblyAICall {
  const apiKey = resolveApiKey(config)
  const baseUrl = resolveBaseUrl(config)
  const timeoutMs = config.timeoutMs ?? ASSEMBLYAI_DEFAULT_TIMEOUT_MS
  return {
    apiKey,
    baseUrl,
    deadline: Date.now() + timeoutMs,
    signal: AbortSignal.timeout(timeoutMs),
    maxRetries: config.maxRetries ?? ASSEMBLYAI_DEFAULT_MAX_RETRIES,
  }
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
 * Waits for the given time.
 *
 * @param ms - Milliseconds to wait.
 * @returns A promise that resolves after `ms`.
 */
export function sleep(ms: number): Promise<void> {
  return new Promise<void>((resolve) => setTimeout(resolve, ms))
}

/**
 * Builds the error for a call that ran past its deadline.
 *
 * @param transcriptId - The transcript id, when one was created.
 * @param cause - The abort error, when an in-flight request was cancelled.
 * @returns The `TIMEOUT` error.
 */
export function timeoutError(transcriptId?: string, cause?: unknown): AssemblyAIApiError {
  return new AssemblyAIApiError({
    status: 0,
    code: 'TIMEOUT',
    message:
      `AssemblyAI call timed out${transcriptId ? ` waiting for transcript ${transcriptId}` : ''}` +
      ' — raise config.timeoutMs for long audio, or run the call in a background job',
    transcriptId,
    cause,
  })
}

/**
 * Parses a response body as JSON, tolerating an empty or non-JSON body.
 *
 * @param text - The raw response text.
 * @returns The parsed value, or `undefined` when the body is empty or not JSON.
 */
export const parseJson = (text: string): unknown => {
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
 * Narrows a parsed error response to AssemblyAI's `{ error, status }` shape.
 *
 * @param parsed - The parsed response body.
 * @returns The error body, or `undefined` when the body was not a JSON object.
 */
const toErrorBody = (parsed: unknown): AssemblyAIErrorBody | undefined => {
  if (!isRecord(parsed)) return undefined
  return {
    ...(typeof parsed.error === 'string' ? { error: parsed.error } : {}),
    ...(typeof parsed.status === 'string' ? { status: parsed.status } : {}),
  }
}

/**
 * Builds the error for a non-2xx AssemblyAI response.
 *
 * @param status - HTTP status.
 * @param text - Raw response body.
 * @param route - The request, for the message.
 * @returns The error to throw.
 */
function httpError(status: number, text: string, route: string): AssemblyAIApiError {
  const body = toErrorBody(parseJson(text))
  const raw = text.trim()
  const detail =
    body?.error ??
    (raw
      ? raw.length > MAX_RAW_DETAIL_LENGTH
        ? `${raw.slice(0, MAX_RAW_DETAIL_LENGTH)}…`
        : raw
      : 'no response body')
  const hint =
    status === 401
      ? ' — check the AssemblyAI API key (ASSEMBLYAI_API_KEY)'
      : status === 429
        ? ' — rate limited by AssemblyAI; retry later or lower request concurrency'
        : ''
  return new AssemblyAIApiError({
    status,
    message: `AssemblyAI API error ${status} on ${route}: ${detail}${hint}`,
    body,
  })
}

/**
 * Builds the error for a request that got no usable response.
 *
 * @param call - The call settings (to tell a deadline abort from a network failure).
 * @param route - The request, for the message.
 * @param error - The error `fetch` (or reading the body) threw.
 * @returns The error to throw.
 */
function transportError(call: AssemblyAICall, route: string, error: unknown): AssemblyAIApiError {
  const name = error instanceof Error ? error.name : undefined
  if (call.signal.aborted || name === 'TimeoutError' || name === 'AbortError') {
    return timeoutError(undefined, error)
  }
  const cause = error instanceof Error ? error.cause : undefined
  const code = isRecord(cause) && typeof cause.code === 'string' ? cause.code : undefined
  const message = error instanceof Error ? error.message : String(error)
  return new AssemblyAIApiError({
    status: 0,
    code: code ?? 'NETWORK_ERROR',
    message: `AssemblyAI request failed on ${route}: ${message}${code ? ` (${code})` : ''}`,
    cause: error,
  })
}

/**
 * Sends one request, retrying rate-limited / unavailable responses with
 * backoff while the call's deadline allows.
 *
 * @param call - The call settings.
 * @param req - The request.
 * @returns The successful response, read in full.
 * @throws {AssemblyAIApiError} On a non-2xx response, a network failure, or a timeout.
 */
export async function request(
  call: AssemblyAICall,
  req: AssemblyAIRequest,
): Promise<AssemblyAIResponse> {
  const headers: Record<string, string> = { Authorization: call.apiKey }
  let body: string | Uint8Array<ArrayBuffer> | undefined
  if (req.json !== undefined) {
    headers['Content-Type'] = 'application/json'
    body = JSON.stringify(req.json)
  } else if (req.binary !== undefined) {
    headers['Content-Type'] = 'application/octet-stream'
    body = req.binary
  }

  for (let attempt = 0; ; attempt++) {
    let response: Response
    let text: string
    try {
      response = await fetch(`${call.baseUrl}${req.path}`, {
        method: req.method,
        headers,
        body,
        // Never follow a redirect: it would carry the Authorization header to another host.
        redirect: 'error',
        signal: call.signal,
      })
      text = await response.text()
    } catch (error) {
      throw transportError(call, req.route, error)
    }

    if (response.ok) return { status: response.status, text }

    const retryable =
      RETRYABLE_STATUSES.has(response.status) ||
      (req.method === 'GET' && RETRYABLE_GET_STATUSES.has(response.status))
    if (retryable && attempt < call.maxRetries) {
      const delay = retryDelayMs(response.headers.get('retry-after'), attempt)
      if (Date.now() + delay < call.deadline) {
        await sleep(delay)
        continue
      }
    }
    throw httpError(response.status, text, req.route)
  }
}

/**
 * Sends one request and parses the JSON body.
 *
 * @param call - The call settings.
 * @param req - The request.
 * @returns The status and parsed body.
 * @throws {AssemblyAIApiError} As {@link request}, plus `INVALID_RESPONSE` for a non-JSON 2xx body.
 */
export async function requestJson(
  call: AssemblyAICall,
  req: AssemblyAIRequest,
): Promise<AssemblyAIJsonResponse> {
  const { status, text } = await request(call, req)
  const data = parseJson(text)
  if (data === undefined) {
    throw new AssemblyAIApiError({
      status,
      code: 'INVALID_RESPONSE',
      message: `AssemblyAI returned a non-JSON response on ${req.route}`,
    })
  }
  return { status, data }
}
