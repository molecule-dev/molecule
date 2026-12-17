/**
 * Groq HTTP transport — one authenticated `fetch` against Groq's
 * OpenAI-compatible REST API, with no SDK in between.
 *
 * This is the bond's vendor boundary: every request the bond sends goes
 * through {@link groqFetch}, which reads the configuration when it is called,
 * turns a non-2xx response into a {@link GroqApiError} and reports each
 * failure to `trackBondFailure` before throwing it.
 *
 * @module
 */

// Side-effect import: registers this bond's secret definitions so the
// runtime registry is populated even when transport.js is imported directly
// (not through the package barrel).
import './secrets.js'

import { trackBondFailure } from '@molecule/api-analytics'
import { configNotConfiguredError } from '@molecule/api-secrets'

import { GROQ_DEFAULT_BASE_URL } from './constants.js'
import { GroqApiError } from './errors.js'
import type { GroqErrorBody } from './types.js'
import { isRecord, parseRetryAfterSeconds } from './utilities.js'

/** This bond's capability id in `bond.failure` telemetry. */
const BOND = 'ai-groq'

/** One request to the Groq API. */
export interface GroqRequest {
  /** What the bond is doing, as recorded in failure telemetry (`chat`, `listModels`). */
  operation: string
  /** What stops working without the API key, for the config-missing message. */
  capability: string
  /** HTTP method. */
  method: 'GET' | 'POST'
  /** Path under the base URL, with its leading slash (`/chat/completions`). */
  path: string
  /** API key override; `GROQ_API_KEY` is read when omitted. */
  apiKey?: string
  /** Base URL override; `GROQ_BASE_URL`, then the default, is read when omitted. */
  baseUrl?: string
  /** JSON request body. */
  body?: unknown
  /** Extra request headers. */
  headers?: Record<string, string>
  /** The CALLER's cancellation signal. Its abort is rethrown and never recorded as a failure. */
  signal?: AbortSignal
  /** The bond's own deadline, used when the caller passed no signal. */
  deadline?: AbortSignal
}

/**
 * Record one failed Groq operation. The error is reported by a class-stable
 * name only: Groq's own message can carry the account's organization id and
 * limits, and a request body is never part of it.
 *
 * @param operation - What the bond was doing.
 * @param name - The failure class (`GroqHttp429`, `GroqNetworkError`, …).
 * @param detail - Groq's error code, when there was one.
 */
export function trackGroqFailure(operation: string, name: string, detail?: string): void {
  trackBondFailure({ bond: BOND, operation, error: { name }, ...(detail ? { detail } : {}) })
}

/**
 * Resolve the API base URL on each call (late secrets resolution is honored),
 * trimming any trailing slash.
 *
 * @param override - A configured base URL that wins over the environment.
 * @returns The base URL without a trailing slash.
 */
export function resolveBaseUrl(override?: string): string {
  return (override || process.env.GROQ_BASE_URL || GROQ_DEFAULT_BASE_URL).replace(/\/+$/, '')
}

/**
 * Resolve the API key on each call — never at import time — so a
 * `GROQ_API_KEY` resolved into `process.env` after this module is imported
 * (a secrets bond resolving at startup) is the value used on the next request.
 *
 * @param request - The key override, and the operation and capability to report when it is missing.
 * @returns The API key.
 * @throws {Error} The tagged config-missing error (503, `config.notConfigured`) naming `GROQ_API_KEY`.
 */
export function resolveApiKey(
  request: Pick<GroqRequest, 'apiKey' | 'operation' | 'capability'>,
): string {
  const apiKey = request.apiKey || process.env.GROQ_API_KEY
  if (!apiKey) {
    trackGroqFailure(request.operation, 'GroqNotConfigured')
    // Tagged config-missing error → clean 503 + 'config.notConfigured'
    // instead of an opaque Groq 401 from an unauthenticated request.
    throw configNotConfiguredError('GROQ_API_KEY', request.capability)
  }
  return apiKey
}

/**
 * Narrow a rejected response's text to Groq's `{ error: { message, type, code } }` shape.
 *
 * @param text - The raw response text.
 * @returns The `error` object, or `undefined` when the body was empty, not JSON or carried none.
 */
export function parseErrorBody(text: string): GroqErrorBody | undefined {
  if (!text) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (_error) {
    // Intentional: a non-JSON body (a gateway's HTML page, plain text) is
    // reported by the caller through the raw text, so there is nothing to log.
    return undefined
  }
  const error = isRecord(parsed) ? parsed.error : undefined
  // Some gateways in front of Groq answer `{ "error": "message" }`.
  if (typeof error === 'string' && error) return { message: error }
  if (!isRecord(error)) return undefined
  const body: GroqErrorBody = {}
  if (typeof error.message === 'string') body.message = error.message
  if (typeof error.type === 'string') body.type = error.type
  if (typeof error.code === 'string') body.code = error.code
  if (typeof error.failed_generation === 'string') body.failed_generation = error.failed_generation
  return body
}

/**
 * Build the error for a non-2xx response, reading its body once.
 *
 * @param response - The rejected response.
 * @param request - The request it answered.
 * @returns The error to throw.
 */
async function toApiError(response: Response, request: GroqRequest): Promise<GroqApiError> {
  let text = ''
  try {
    text = await response.text()
  } catch (error) {
    // The caller's own cancellation ends the request with their reason. Any
    // other unreadable body (a connection reset while the error document
    // streams) only loses the detail: the status is already known.
    if (request.signal?.aborted) throw error
  }
  return new GroqApiError(
    response.status,
    parseErrorBody(text),
    text,
    parseRetryAfterSeconds(response.headers.get('retry-after')),
  )
}

/**
 * Send one request to the Groq API.
 *
 * The API key and base URL are read here, on every call. Each failure is
 * reported to `trackBondFailure` before it is thrown, except the caller's own
 * abort, which is not a Groq failure.
 *
 * @param request - The request to send.
 * @returns The 2xx response, its body unread.
 * @throws {GroqApiError} When Groq answers with a non-2xx status.
 * @throws {Error} The tagged config-missing error when `GROQ_API_KEY` is not set, or the
 *   runtime's own error when no response arrived (DNS, TLS, a reset connection, the deadline).
 */
export async function groqFetch(request: GroqRequest): Promise<Response> {
  const apiKey = resolveApiKey(request)
  const url = `${resolveBaseUrl(request.baseUrl)}${request.path}`
  const hasBody = request.body !== undefined

  let response: Response
  try {
    response = await fetch(url, {
      method: request.method,
      redirect: 'error',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        ...(hasBody ? { 'Content-Type': 'application/json' } : {}),
        ...request.headers,
      },
      ...(hasBody ? { body: JSON.stringify(request.body) } : {}),
      signal: request.signal ?? request.deadline,
    })
  } catch (error) {
    if (!request.signal?.aborted) {
      trackGroqFailure(
        request.operation,
        request.deadline?.aborted ? 'GroqTimeout' : 'GroqNetworkError',
      )
    }
    throw error
  }
  if (response.ok) return response

  const error = await toApiError(response, request)
  trackGroqFailure(request.operation, `GroqHttp${error.status}`, error.code)
  throw error
}
