/**
 * OpenRouter HTTP transport — one authenticated `fetch` against OpenRouter's
 * REST API, with no SDK in between.
 *
 * This is the bond's vendor boundary: every request the bond sends goes
 * through {@link openrouterFetch}, which reads the configuration when it is
 * called, turns a non-2xx response into an {@link OpenRouterApiError} and
 * reports each failure to `trackBondFailure` before throwing it.
 *
 * @module
 */

// Side-effect import: registers this bond's secret definitions so the
// runtime registry is populated even when transport.js is imported directly
// (not through the package barrel).
import './secrets.js'

import { trackBondFailure } from '@molecule/api-analytics'
import { getLogger } from '@molecule/api-bond'
import { configNotConfiguredError } from '@molecule/api-secrets'

import { OPENROUTER_DEFAULT_BASE_URL } from './constants.js'
import { OpenRouterApiError } from './errors.js'
import type { OpenRouterErrorBody } from './types.js'
import { isHeaderSafe, isRecord, parseRetryAfterSeconds } from './utilities.js'

const logger = getLogger()

/** This bond's capability id in `bond.failure` telemetry. */
const BOND = 'ai-openrouter'

/** One request to the OpenRouter API. */
export interface OpenRouterRequest {
  /** What the bond is doing, as recorded in failure telemetry (`chat`, `listModels`). */
  operation: string
  /** HTTP method. */
  method: 'GET' | 'POST'
  /** Path under the base URL, with its leading slash (`/chat/completions`). */
  path: string
  /** The resolved API key; the `Authorization` header is left out when it is empty. */
  apiKey?: string
  /** Base URL override; `OPENROUTER_BASE_URL`, then the default, is read when omitted. */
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

/** Attribution values that override `OPENROUTER_SITE_URL` / `OPENROUTER_APP_NAME`. */
export interface OpenRouterAttribution {
  /** Your app's URL, sent as `HTTP-Referer`. */
  siteUrl?: string
  /** Your app's name, sent as `X-Title`. */
  appName?: string
}

/**
 * Record one failed OpenRouter operation. The error is reported by a
 * class-stable name only: OpenRouter's own message can carry the account's
 * credit balance or the flagged input, and a request body is never part of it.
 *
 * @param operation - What the bond was doing.
 * @param name - The failure class (`OpenRouterHttp429`, `OpenRouterNetworkError`, …).
 * @param detail - OpenRouter's error code, when there was one.
 */
export function trackOpenRouterFailure(operation: string, name: string, detail?: string): void {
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
  return (override || process.env.OPENROUTER_BASE_URL || OPENROUTER_DEFAULT_BASE_URL).replace(
    /\/+$/,
    '',
  )
}

/**
 * Resolve the API key on each call — never at import time — so an
 * `OPENROUTER_API_KEY` resolved into `process.env` after this module is
 * imported (a secrets bond resolving at startup) is the value used on the next
 * request.
 *
 * @param override - A configured key that wins over the environment.
 * @param operation - The operation to report when the key is missing.
 * @returns The API key.
 * @throws {Error} The tagged config-missing error (503, `config.notConfigured`) naming `OPENROUTER_API_KEY`.
 */
export function resolveApiKey(override: string | undefined, operation: string): string {
  const apiKey = override || process.env.OPENROUTER_API_KEY
  if (!apiKey) {
    trackOpenRouterFailure(operation, 'OpenRouterNotConfigured')
    // Tagged config-missing error → clean 503 + 'config.notConfigured'
    // instead of an opaque OpenRouter 401 from an unauthenticated request.
    throw configNotConfiguredError('OPENROUTER_API_KEY', 'OpenRouter AI chat')
  }
  return apiKey
}

/**
 * Build OpenRouter's optional app-attribution headers (`HTTP-Referer`,
 * `X-Title`) from the overrides or, on each call, the environment. A value
 * `fetch` cannot send as a header (a line break, or a character outside
 * Latin-1) is left out with a warning rather than failing the request.
 *
 * @param attribution - Values that override the environment.
 * @returns The headers to send; empty when neither value is set.
 */
export function attributionHeaders(
  attribution: OpenRouterAttribution = {},
): Record<string, string> {
  const headers: Record<string, string> = {}
  const entries: Array<[header: string, value: string | undefined, source: string]> = [
    ['HTTP-Referer', attribution.siteUrl || process.env.OPENROUTER_SITE_URL, 'OPENROUTER_SITE_URL'],
    ['X-Title', attribution.appName || process.env.OPENROUTER_APP_NAME, 'OPENROUTER_APP_NAME'],
  ]
  for (const [header, raw, source] of entries) {
    const value = raw?.trim()
    if (!value) continue
    if (!isHeaderSafe(value)) {
      logger.warn(
        `${source} cannot be sent as the ${header} header (it holds a line break or a character outside Latin-1); the header was left out`,
      )
      continue
    }
    headers[header] = value
  }
  return headers
}

/**
 * Narrow a rejected response's text to OpenRouter's `{ error: { code, message, metadata } }` shape.
 *
 * @param text - The raw response text.
 * @returns The `error` object, or `undefined` when the body was empty, not JSON or carried none.
 */
export function parseErrorBody(text: string): OpenRouterErrorBody | undefined {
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
  // Some gateways in front of OpenRouter answer `{ "error": "message" }`.
  if (typeof error === 'string' && error) return { message: error }
  if (!isRecord(error)) return undefined
  const body: OpenRouterErrorBody = {}
  if (typeof error.message === 'string') body.message = error.message
  if (typeof error.code === 'string' || typeof error.code === 'number') body.code = error.code
  if (isRecord(error.metadata)) body.metadata = error.metadata
  return body
}

/**
 * Build the error for a non-2xx response, reading its body once.
 *
 * @param response - The rejected response.
 * @param request - The request it answered.
 * @returns The error to throw.
 */
async function toApiError(
  response: Response,
  request: OpenRouterRequest,
): Promise<OpenRouterApiError> {
  let text = ''
  try {
    text = await response.text()
  } catch (error) {
    // The caller's own cancellation ends the request with their reason. Any
    // other unreadable body (a connection reset while the error document
    // streams) only loses the detail: the status is already known.
    if (request.signal?.aborted) throw error
    logger.debug('OpenRouter error body could not be read', { status: response.status, error })
  }
  return new OpenRouterApiError(
    response.status,
    parseErrorBody(text),
    text,
    parseRetryAfterSeconds(response.headers.get('retry-after')),
  )
}

/**
 * Send one request to the OpenRouter API.
 *
 * The base URL is read here, on every call. Each failure is reported to
 * `trackBondFailure` before it is thrown, except the caller's own abort, which
 * is not an OpenRouter failure.
 *
 * @param request - The request to send.
 * @returns The 2xx response, its body unread.
 * @throws {OpenRouterApiError} When OpenRouter answers with a non-2xx status.
 * @throws {Error} The runtime's own error when no response arrived (DNS, TLS, a reset connection, the deadline).
 */
export async function openrouterFetch(request: OpenRouterRequest): Promise<Response> {
  const url = `${resolveBaseUrl(request.baseUrl)}${request.path}`
  const hasBody = request.body !== undefined

  let response: Response
  try {
    response = await fetch(url, {
      method: request.method,
      redirect: 'error',
      headers: {
        ...(request.apiKey ? { Authorization: `Bearer ${request.apiKey}` } : {}),
        ...(hasBody ? { 'Content-Type': 'application/json' } : {}),
        ...request.headers,
      },
      ...(hasBody ? { body: JSON.stringify(request.body) } : {}),
      signal: request.signal ?? request.deadline,
    })
  } catch (error) {
    if (!request.signal?.aborted) {
      trackOpenRouterFailure(
        request.operation,
        request.deadline?.aborted ? 'OpenRouterTimeout' : 'OpenRouterNetworkError',
      )
    }
    throw error
  }
  if (response.ok) return response

  const error = await toApiError(response, request)
  trackOpenRouterFailure(request.operation, `OpenRouterHttp${error.status}`, error.code)
  throw error
}
