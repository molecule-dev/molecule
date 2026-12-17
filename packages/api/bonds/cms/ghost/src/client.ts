/**
 * Ghost HTTP client — a thin `fetch` wrapper around the Content API browse
 * endpoints.
 *
 * @module
 */

// Side-effect import: registers this bond's secret definitions so the
// runtime registry is populated even when client.js is imported directly.
import './secrets.js'

import { trackBondFailure } from '@molecule/api-analytics'

import { GHOST_ACCEPT_VERSION, resolveGhostRequestConfig } from './config.js'
import { isRecord } from './query.js'
import type { GhostBrowsePage, GhostRequestContext, GhostResource } from './types.js'

/** How long one request may take before it is aborted, in milliseconds. */
export const GHOST_TIMEOUT_MS = 10_000

/** What replaces the Content API key wherever a response body repeats it. */
const KEY_PLACEHOLDER = '[GHOST_CONTENT_API_KEY]'

/**
 * Ghost gave no answer: a non-2xx response, a refused redirect, a network
 * failure or timeout, or a body the bond cannot read.
 *
 * `status` is the HTTP status (`undefined` when no response arrived), `type`
 * is Ghost's error type when the body carried one (e.g. `UnauthorizedError`,
 * `NotFoundError`, `BadRequestError`), `code` is Ghost's error code when
 * present (e.g. `FILTER_SYNTAX`, `FILTER_KEY_REFUSED`), and `body` is the
 * parsed response body. Deliberately NOT tagged with `statusCode` /
 * `errorKey`: Ghost's status describes OUR request to Ghost (a 401 is a bad
 * key), not the caller's request to the app, so the API middleware must fall
 * through to its generic 500.
 */
export class GhostApiError extends Error {
  /** HTTP status of the Ghost response; `undefined` when none arrived. */
  readonly status: number | undefined
  /** Ghost's error type from the body, when present. */
  readonly type: string | undefined
  /** Ghost's error code from the body, when present. */
  readonly code: string | undefined
  /** The parsed response body (or the start of a non-JSON one), when a response arrived. */
  readonly body: unknown

  /**
   * Builds the error for a request that produced no answer.
   * @param message - What went wrong.
   * @param details - The response status, error type and code, body, and underlying cause.
   * @param details.status - HTTP status of the response, if one arrived.
   * @param details.type - Ghost's error type, if the body carried one.
   * @param details.code - Ghost's error code, if the body carried one.
   * @param details.body - The parsed response body, if one arrived.
   * @param details.cause - The underlying error (a network failure, redirect or timeout).
   */
  constructor(
    message: string,
    details: {
      status?: number
      type?: string
      code?: string
      body?: unknown
      cause?: unknown
    } = {},
  ) {
    super(message, details.cause === undefined ? undefined : { cause: details.cause })
    this.name = 'GhostApiError'
    this.status = details.status
    this.type = details.type
    this.code = details.code
    this.body = details.body
  }
}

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
    // Intentional: a non-JSON body (an HTML gateway page, plain text) is
    // reported by the caller via the raw text, so there is nothing to log here.
    return undefined
  }
}

/**
 * Picks a value when it is a non-empty string.
 * @param value - Any value.
 * @returns The string, or `undefined`.
 */
const nonEmptyString = (value: unknown): string | undefined =>
  typeof value === 'string' && value !== '' ? value : undefined

/**
 * Reads the first error of Ghost's error body
 * (`{ errors: [{ message, context, type | errorType, code }] }`).
 * @param parsed - The parsed response body.
 * @returns The error type, code and message, when present.
 */
const errorOf = (parsed: unknown): { type?: string; code?: string; message?: string } => {
  const first = isRecord(parsed) && Array.isArray(parsed.errors) ? parsed.errors[0] : undefined
  if (!isRecord(first)) return {}
  const type = nonEmptyString(first.type) ?? nonEmptyString(first.errorType)
  const code = nonEmptyString(first.code)
  const message = [nonEmptyString(first.message), nonEmptyString(first.context)]
    .filter(Boolean)
    .join(' ')
  return {
    ...(type ? { type } : {}),
    ...(code ? { code } : {}),
    ...(message ? { message } : {}),
  }
}

/**
 * Whether a fetch failure was a refused redirect (`redirect: 'error'`), found
 * anywhere on the error's `cause` chain.
 * @param error - What `fetch` threw.
 * @returns `true` when the failure names a redirect.
 */
const isRedirectFailure = (error: unknown): boolean => {
  let current = error
  for (let depth = 0; depth < 5 && isRecord(current); depth++) {
    if (typeof current.message === 'string' && /redirect/i.test(current.message)) return true
    current = current.cause
  }
  return false
}

/**
 * Names the setting to check for a status that means the bond is misconfigured.
 * @param status - The HTTP status.
 * @param endpoint - The endpoint URL (without the key).
 * @returns The hint, or an empty string.
 */
const hintFor = (status: number, endpoint: string): string => {
  if (status === 401) {
    return ' — check GHOST_CONTENT_API_KEY (Ghost Admin → Settings → Integrations → Content API key)'
  }
  if (status === 404) return ` — no Ghost Content API at ${endpoint}; check GHOST_URL`
  return ''
}

/**
 * Reports a failure to bond telemetry and hands the error back to be thrown.
 * Only class-stable facts are reported — never the key or query values.
 * @param operation - The `CmsProvider` operation that failed.
 * @param name - The failure class (e.g. `GhostHttp401`, `GhostTimeout`).
 * @param error - The error about to be thrown.
 * @returns The same error.
 */
export const ghostFailure = (
  operation: string,
  name: string,
  error: GhostApiError,
): GhostApiError => {
  const detail = error.code ?? error.type
  trackBondFailure({
    bond: 'cms-ghost',
    operation,
    error: { name },
    ...(detail ? { detail } : {}),
  })
  return error
}

/**
 * Fetches one page of a Content API browse endpoint (`/posts/`, `/pages/`,
 * `/tags/`, `/authors/`).
 *
 * The environment is read INSIDE the call (see `resolveGhostRequestConfig`).
 * The key travels as the `key` query parameter, as the Content API requires;
 * it never appears in an error. Every query value is URL-encoded. Redirects
 * are refused.
 *
 * @param resource - The resource to browse.
 * @param query - The browse parameters (`filter`, `limit`, `page`, `order`, `include`).
 * @param context - The operation, for telemetry.
 * @returns The page of resources, with Ghost's pagination total and applied page size.
 * @throws {Error} A tagged config error when a setting is missing or malformed.
 * @throws {GhostApiError} When Ghost gave no answer (non-2xx — including a 404
 *   for a wrong GHOST_URL — redirect, network failure, timeout, or a body
 *   without the resource list).
 */
export async function ghostBrowse(
  resource: GhostResource,
  query: URLSearchParams,
  context: GhostRequestContext,
): Promise<GhostBrowsePage> {
  const config = resolveGhostRequestConfig()
  const endpoint = `${config.apiUrl}/${resource}/`
  const params = new URLSearchParams(query)
  params.set('key', config.key)

  let response: Response
  let text: string
  try {
    response = await fetch(`${endpoint}?${params.toString()}`, {
      method: 'GET',
      redirect: 'error',
      headers: { Accept: 'application/json', 'Accept-Version': GHOST_ACCEPT_VERSION },
      signal: AbortSignal.timeout(GHOST_TIMEOUT_MS),
    })
    text = await response.text()
  } catch (error) {
    const timedOut = isRecord(error) && error.name === 'TimeoutError'
    const redirected = !timedOut && isRedirectFailure(error)
    throw ghostFailure(
      context.operation,
      timedOut ? 'GhostTimeout' : redirected ? 'GhostRedirect' : 'GhostNetworkError',
      new GhostApiError(
        timedOut
          ? `Ghost request timed out after ${GHOST_TIMEOUT_MS} ms`
          : redirected
            ? `Ghost redirected the request to ${endpoint} and redirects are refused — set GHOST_URL to the exact API URL from Ghost Admin → Settings → Integrations (your Admin domain, e.g. https://example.ghost.io)`
            : 'Ghost request failed before a response arrived',
        { cause: error },
      ),
    )
  }

  // A proxy or error page may echo the request URL; never let the key into an error.
  const safeText = text.split(config.key).join(KEY_PLACEHOLDER)
  const parsed = parseJson(safeText)
  const body = parsed ?? (safeText.slice(0, 500) || undefined)

  if (!response.ok) {
    const { type, code, message } = errorOf(parsed)
    const labels = [type, code].filter(Boolean).join(', ')
    const suffix = `${labels ? ` (${labels})` : ''}${message ? `: ${message.slice(0, 300)}` : ''}`
    throw ghostFailure(
      context.operation,
      `GhostHttp${response.status}`,
      new GhostApiError(
        `Ghost API error ${response.status}${suffix}${hintFor(response.status, endpoint)}`,
        { status: response.status, type, code, body },
      ),
    )
  }

  const items = isRecord(parsed) ? parsed[resource] : undefined
  if (!isRecord(parsed) || !Array.isArray(items)) {
    throw ghostFailure(
      context.operation,
      'GhostInvalidResponse',
      new GhostApiError(`Ghost returned a body without a ${resource} list`, {
        status: response.status,
        body,
      }),
    )
  }

  const meta = isRecord(parsed.meta) ? parsed.meta : {}
  const pagination = isRecord(meta.pagination) ? meta.pagination : {}
  return {
    items,
    ...(typeof pagination.total === 'number' ? { total: pagination.total } : {}),
    ...(typeof pagination.limit === 'number' ? { limit: pagination.limit } : {}),
  }
}
