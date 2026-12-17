/**
 * Mapbox HTTP client — a thin `fetch` wrapper for the Directions API v5 and
 * the Matrix API v1.
 *
 * @module
 */

// Side-effect import: registers this bond's secret definitions so the
// runtime registry is populated even when client.js is imported directly
// (not through the package barrel).
import './secrets.js'

import { trackBondFailure } from '@molecule/api-analytics'
import { configNotConfiguredError } from '@molecule/api-secrets'

/** Mapbox's API base URL. Override with `MAPBOX_BASE_URL`. */
export const MAPBOX_DEFAULT_BASE_URL = 'https://api.mapbox.com'

/** How long one request may take before it is aborted, in milliseconds. */
export const MAPBOX_TIMEOUT_MS = 10_000

/** The bond name reported to failure telemetry. */
const BOND = 'directions-mapbox'

/** A provider operation, as reported to failure telemetry. */
export type MapboxOperation = 'getRoute' | 'getDistanceMatrix'

/**
 * Mapbox response codes that mean "no route between these points" — an
 * answer, not a failure: `getRoute()` resolves `[]` and a matrix resolves
 * `null` cells.
 */
const NO_ROUTE_CODES: ReadonlySet<string> = new Set(['NoRoute', 'NoSegment'])

/**
 * Mapbox gave no usable answer: a non-2xx response (an invalid token, a
 * token without the needed scope, a rate limit, an exhausted quota), a
 * network failure or timeout, or a body that is not the expected JSON.
 *
 * `status` is the HTTP status (`undefined` when no response arrived), `code`
 * is Mapbox's response code when the body carried one (e.g.
 * `'InvalidInput'`, `'ProfileNotFound'`), and `body` is the parsed response
 * body. Deliberately NOT tagged with `statusCode` / `errorKey`: the failure
 * describes OUR request to Mapbox, not the caller's request to the app, so
 * the API middleware answers with its generic 500 rather than echo, say,
 * Mapbox's 401 for a bad token.
 */
export class MapboxDirectionsApiError extends Error {
  /** HTTP status of the Mapbox response; `undefined` when none arrived. */
  readonly status: number | undefined
  /** Mapbox's response code from the body, when present. */
  readonly code: string | undefined
  /** The parsed response body (or the start of a non-JSON one), when a response arrived. */
  readonly body: unknown

  /**
   * Builds the error for a Mapbox request that produced no usable answer.
   * @param message - What went wrong.
   * @param details - The response status, Mapbox code, body, and underlying cause.
   * @param details.status - HTTP status of the response, if one arrived.
   * @param details.code - Mapbox's response code, if the body carried one.
   * @param details.body - The parsed response body, if one arrived.
   * @param details.cause - The underlying error (a network failure or timeout).
   */
  constructor(
    message: string,
    details: { status?: number; code?: string; body?: unknown; cause?: unknown } = {},
  ) {
    super(message, details.cause === undefined ? undefined : { cause: details.cause })
    this.name = 'MapboxDirectionsApiError'
    this.status = details.status
    this.code = details.code
    this.body = details.body
  }
}

/**
 * Whether a value is a non-null, non-array object (a JSON object on the wire).
 * @param value - The parsed value.
 * @returns `true` for a plain object.
 */
export const isRecord = (value: unknown): value is Record<string, unknown> =>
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
    // Intentional: a non-JSON body (an HTML gateway page, plain text) is
    // reported by the caller via the raw text, so there is nothing to log here.
    return undefined
  }
}

/**
 * Reads a short string field from a parsed body.
 * @param parsed - The parsed response body.
 * @param field - The field name.
 * @returns The value, capped at 200 characters, or `undefined`.
 */
const stringField = (parsed: unknown, field: string): string | undefined => {
  if (!isRecord(parsed)) return undefined
  const value = parsed[field]
  return typeof value === 'string' && value !== '' ? value.slice(0, 200) : undefined
}

/**
 * Reports a failure class to bond telemetry. Only class-stable facts are
 * reported — never a coordinate, the token, a URL, or a response message.
 * @param operation - The provider operation that failed.
 * @param name - The failure class (e.g. `MapboxHttp401`, `MapboxTimeout`).
 * @param detail - Mapbox's response code, when there is one.
 */
const report = (operation: MapboxOperation, name: string, detail?: string): void => {
  trackBondFailure({
    bond: BOND,
    operation,
    error: { name },
    ...(detail === undefined ? {} : { detail }),
  })
}

/**
 * Reports a no-answer failure and hands the error back to be thrown.
 * @param operation - The provider operation that failed.
 * @param name - The failure class.
 * @param error - The error about to be thrown.
 * @returns The same error.
 */
const failure = (
  operation: MapboxOperation,
  name: string,
  error: MapboxDirectionsApiError,
): MapboxDirectionsApiError => {
  report(operation, name, error.code)
  return error
}

/**
 * Builds (and reports) the error for a 2xx body that does not have the
 * documented shape.
 * @param operation - The provider operation.
 * @param what - Which part of the body is wrong, for the message.
 * @param body - The parsed body.
 * @returns The error, ready to throw.
 */
export const invalidMapboxResponse = (
  operation: MapboxOperation,
  what: string,
  body?: unknown,
): MapboxDirectionsApiError =>
  failure(
    operation,
    'MapboxInvalidResponse',
    new MapboxDirectionsApiError(`Mapbox returned an unexpected response: ${what}`, { body }),
  )

/**
 * Reads `MAPBOX_ACCESS_TOKEN` (on each call, so a secret resolved into
 * `process.env` after import is used), trimmed of the stray whitespace or
 * newline a secret file often carries.
 *
 * @returns The token.
 * @throws {Error} A tagged config-missing error (503, `config.notConfigured`)
 *   naming `MAPBOX_ACCESS_TOKEN` when it is not set.
 */
export const requireMapboxAccessToken = (): string => {
  const token = process.env.MAPBOX_ACCESS_TOKEN?.trim()
  if (!token) throw configNotConfiguredError('MAPBOX_ACCESS_TOKEN', 'Directions')
  return token
}

/**
 * Whether a URL host is this machine — the only place plain http may carry
 * the access token.
 * @param hostname - `URL.hostname`.
 * @returns `true` for localhost, `*.localhost`, 127.0.0.0/8 and `[::1]`.
 */
const isLoopbackHost = (hostname: string): boolean =>
  hostname === 'localhost' ||
  hostname.endsWith('.localhost') ||
  hostname === '[::1]' ||
  /^127(?:\.\d{1,3}){3}$/.test(hostname)

/**
 * Resolves the API base URL from the environment on each call, trimming any
 * trailing slash.
 *
 * @returns The base URL without a trailing slash.
 * @throws {Error} When `MAPBOX_BASE_URL` is not an https URL (or http on this
 *   machine) without query, fragment or credentials.
 */
export const resolveMapboxBaseUrl = (): string => {
  const raw = (process.env.MAPBOX_BASE_URL || MAPBOX_DEFAULT_BASE_URL).trim().replace(/\/+$/, '')
  let url: URL | undefined
  try {
    url = new URL(raw)
  } catch (_error) {
    // Intentional: reported below as the configuration error it is.
    url = undefined
  }
  if (
    url === undefined ||
    !(url.protocol === 'https:' || (url.protocol === 'http:' && isLoopbackHost(url.hostname))) ||
    url.search !== '' ||
    url.hash !== '' ||
    url.username !== '' ||
    url.password !== ''
  ) {
    throw new Error(
      'MAPBOX_BASE_URL must be an https URL (http only for this machine, since the access ' +
        `token travels in the query string) with no query, fragment or credentials (e.g. ` +
        `${MAPBOX_DEFAULT_BASE_URL}); unset it to use Mapbox directly.`,
    )
  }
  return raw
}

/**
 * Sends one GET request to Mapbox and returns the JSON object it answered.
 *
 * Resolves for a successful answer (`code: 'Ok'`) and for a "no route"
 * answer (`code: 'NoRoute'` / `'NoSegment'`, whatever the HTTP status);
 * check `body.code` to tell them apart.
 *
 * @param operation - The provider operation (for telemetry).
 * @param path - The path after the base URL, starting with `/`. Built only
 *   from validated coordinates and fixed segments.
 * @param params - Query parameters, already safe for a URL (the token is added and encoded here).
 * @param timeoutMs - How long the request may take.
 * @returns The parsed JSON object.
 * @throws {Error} A tagged config-missing error when `MAPBOX_ACCESS_TOKEN` is not set.
 * @throws {MapboxDirectionsApiError} When Mapbox gave no usable answer.
 */
export const requestMapbox = async (
  operation: MapboxOperation,
  path: string,
  params: readonly (readonly [string, string])[],
  timeoutMs: number,
): Promise<Record<string, unknown>> => {
  const token = requireMapboxAccessToken()
  const query = [...params, ['access_token', encodeURIComponent(token)] as const]
    .map(([key, value]) => `${key}=${value}`)
    .join('&')
  // Never log or report this URL: it carries the access token.
  const url = `${resolveMapboxBaseUrl()}${path}?${query}`

  let response: Response
  let text: string
  try {
    response = await fetch(url, {
      method: 'GET',
      redirect: 'error',
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
    })
    text = await response.text()
  } catch (error) {
    const timedOut = isRecord(error) && error.name === 'TimeoutError'
    throw failure(
      operation,
      timedOut ? 'MapboxTimeout' : 'MapboxNetworkError',
      new MapboxDirectionsApiError(
        timedOut
          ? `Mapbox request timed out after ${timeoutMs} ms`
          : 'Mapbox request failed before a response arrived',
        { cause: error },
      ),
    )
  }

  const parsed = parseJson(text)
  const body = parsed ?? (text.slice(0, 500) || undefined)
  const code = stringField(parsed, 'code')

  if (isRecord(parsed) && code !== undefined && NO_ROUTE_CODES.has(code)) return parsed

  if (!response.ok) {
    const message = stringField(parsed, 'message')
    throw failure(
      operation,
      `MapboxHttp${response.status}`,
      new MapboxDirectionsApiError(
        `Mapbox API error ${response.status}${code ? ` ${code}` : ''}${message ? ` (${message})` : ''}`,
        { status: response.status, code, body },
      ),
    )
  }

  if (!isRecord(parsed)) {
    throw failure(
      operation,
      'MapboxInvalidResponse',
      new MapboxDirectionsApiError('Mapbox returned a body that is not a JSON object', {
        status: response.status,
        body,
      }),
    )
  }

  if (code !== 'Ok') {
    const message = stringField(parsed, 'message')
    throw failure(
      operation,
      'MapboxUnexpectedCode',
      new MapboxDirectionsApiError(
        `Mapbox answered ${code ?? 'without a code'}${message ? ` (${message})` : ''}`,
        { status: response.status, code, body },
      ),
    )
  }
  return parsed
}
