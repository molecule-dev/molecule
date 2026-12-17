/**
 * OSRM HTTP client — a thin `fetch` wrapper for the OSRM HTTP API v1
 * `route` and `table` services.
 *
 * @module
 */

// Side-effect import: registers this bond's secret definitions so the
// runtime registry is populated even when client.js is imported directly
// (not through the package barrel).
import './secrets.js'

import { trackBondFailure } from '@molecule/api-analytics'
import type { TravelMode } from '@molecule/api-directions'
import { directionsInputError, TOO_MANY_POINTS_ERROR_KEY } from '@molecule/api-directions'
import { configNotConfiguredError } from '@molecule/api-secrets'

/** The public OSRM demo server: car-only, rate limited, not for production. Override with `OSRM_BASE_URL`. */
export const OSRM_DEFAULT_BASE_URL = 'https://router.project-osrm.org'

/** How long one request may take before it is aborted, in milliseconds. */
export const OSRM_TIMEOUT_MS = 10_000

/** The default `User-Agent` header (the demo server's policy requires one). */
export const OSRM_DEFAULT_USER_AGENT = 'molecule-api-directions-osrm'

/** The environment variable that points each mode at its own server. */
export const OSRM_MODE_BASE_URL_ENV: Readonly<Record<TravelMode, string>> = {
  driving: 'OSRM_DRIVING_BASE_URL',
  walking: 'OSRM_WALKING_BASE_URL',
  cycling: 'OSRM_CYCLING_BASE_URL',
}

/** The demo server's host, which only routes cars whatever profile the URL names. */
const DEMO_HOST = new URL(OSRM_DEFAULT_BASE_URL).hostname

/** The bond name reported to failure telemetry. */
const BOND = 'directions-osrm'

/** A provider operation, as reported to failure telemetry. */
export type OsrmOperation = 'getRoute' | 'getDistanceMatrix'

/**
 * OSRM response codes that mean "no route between these points" — an
 * answer, not a failure: `getRoute()` resolves `[]` and a matrix resolves
 * `null` cells. OSRM sends them with HTTP 400.
 */
const NO_ROUTE_CODES: ReadonlySet<string> = new Set(['NoRoute', 'NoSegment', 'NoTable'])

/**
 * OSRM gave no usable answer: a non-2xx response (a malformed query the
 * server refused, a rate limit, a gateway error), a network failure or
 * timeout, or a body that is not the expected JSON.
 *
 * `status` is the HTTP status (`undefined` when no response arrived), `code`
 * is OSRM's response code when the body carried one (e.g. `'InvalidQuery'`),
 * and `body` is the parsed response body. Deliberately NOT tagged with
 * `statusCode` / `errorKey`: the failure describes OUR request to OSRM, not
 * the caller's request to the app, so the API middleware answers with its
 * generic 500 rather than echo OSRM's status.
 */
export class OsrmApiError extends Error {
  /** HTTP status of the OSRM response; `undefined` when none arrived. */
  readonly status: number | undefined
  /** OSRM's response code from the body, when present. */
  readonly code: string | undefined
  /** The parsed response body (or the start of a non-JSON one), when a response arrived. */
  readonly body: unknown

  /**
   * Builds the error for an OSRM request that produced no usable answer.
   * @param message - What went wrong.
   * @param details - The response status, OSRM code, body, and underlying cause.
   * @param details.status - HTTP status of the response, if one arrived.
   * @param details.code - OSRM's response code, if the body carried one.
   * @param details.body - The parsed response body, if one arrived.
   * @param details.cause - The underlying error (a network failure or timeout).
   */
  constructor(
    message: string,
    details: { status?: number; code?: string; body?: unknown; cause?: unknown } = {},
  ) {
    super(message, details.cause === undefined ? undefined : { cause: details.cause })
    this.name = 'OsrmApiError'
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
 * reported — never a coordinate, a URL, or a response message.
 * @param operation - The provider operation that failed.
 * @param name - The failure class (e.g. `OsrmHttp400`, `OsrmTimeout`).
 * @param detail - OSRM's response code, when there is one.
 */
const report = (operation: OsrmOperation, name: string, detail?: string): void => {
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
const failure = (operation: OsrmOperation, name: string, error: OsrmApiError): OsrmApiError => {
  report(operation, name, error.code)
  return error
}

/**
 * Builds (and reports) the error for a successful body that does not have
 * the documented shape.
 * @param operation - The provider operation.
 * @param what - Which part of the body is wrong, for the message.
 * @returns The error, ready to throw.
 */
export const invalidOsrmResponse = (operation: OsrmOperation, what: string): OsrmApiError =>
  failure(
    operation,
    'OsrmInvalidResponse',
    new OsrmApiError(`OSRM returned an unexpected response: ${what}`),
  )

/**
 * Resolves the OSRM server for a travel mode from the environment, on each
 * call: `OSRM_<MODE>_BASE_URL`, else `OSRM_BASE_URL`, else the public demo
 * server — which routes cars only, so walking and cycling never fall back to
 * it (it would silently answer with a driving route).
 *
 * @param mode - The travel mode.
 * @returns The base URL without a trailing slash.
 * @throws {Error} A tagged config-missing error (503, `config.notConfigured`)
 *   naming `OSRM_<MODE>_BASE_URL` when walking or cycling would reach the
 *   car-only demo server.
 * @throws {Error} When the configured value is not an http(s) URL without
 *   query, fragment or credentials.
 */
export const resolveOsrmBaseUrl = (mode: TravelMode): string => {
  const modeKey = OSRM_MODE_BASE_URL_ENV[mode]
  const specific = process.env[modeKey]?.trim()
  const shared = process.env.OSRM_BASE_URL?.trim()
  const key = specific ? modeKey : 'OSRM_BASE_URL'
  const raw = (specific || shared || OSRM_DEFAULT_BASE_URL).replace(/\/+$/, '')

  let url: URL | undefined
  try {
    url = new URL(raw)
  } catch (_error) {
    // Intentional: reported below as the configuration error it is.
    url = undefined
  }
  if (
    url === undefined ||
    (url.protocol !== 'https:' && url.protocol !== 'http:') ||
    url.search !== '' ||
    url.hash !== '' ||
    url.username !== '' ||
    url.password !== ''
  ) {
    throw new Error(
      `${key} must be an http(s) URL with no query, fragment or credentials ` +
        `(e.g. http://osrm:5000).`,
    )
  }
  if (mode !== 'driving' && url.hostname === DEMO_HOST) {
    throw configNotConfiguredError(modeKey, `${mode} routing`)
  }
  return raw
}

/**
 * Sends one GET request to OSRM and returns the JSON object it answered.
 *
 * Resolves for a successful answer (`code: 'Ok'`) and for a "no route"
 * answer (`code: 'NoRoute'` / `'NoSegment'` / `'NoTable'`, whatever the HTTP
 * status); check `body.code` to tell them apart.
 *
 * @param operation - The provider operation (for telemetry).
 * @param url - The full request URL, built only from a resolved base URL,
 *   fixed segments and validated coordinates.
 * @param timeoutMs - How long the request may take.
 * @param userAgent - The `User-Agent` header.
 * @returns The parsed JSON object.
 * @throws {RangeError} When the server refused the request as too large
 *   (`TooBig`) — tagged 400, `directions.error.tooManyPoints`.
 * @throws {OsrmApiError} When OSRM gave no usable answer.
 */
export const requestOsrm = async (
  operation: OsrmOperation,
  url: string,
  timeoutMs: number,
  userAgent: string,
): Promise<Record<string, unknown>> => {
  let response: Response
  let text: string
  try {
    response = await fetch(url, {
      method: 'GET',
      redirect: 'error',
      headers: { Accept: 'application/json', 'User-Agent': userAgent },
      signal: AbortSignal.timeout(timeoutMs),
    })
    text = await response.text()
  } catch (error) {
    const timedOut = isRecord(error) && error.name === 'TimeoutError'
    throw failure(
      operation,
      timedOut ? 'OsrmTimeout' : 'OsrmNetworkError',
      new OsrmApiError(
        timedOut
          ? `OSRM request timed out after ${timeoutMs} ms`
          : 'OSRM request failed before a response arrived',
        { cause: error },
      ),
    )
  }

  const parsed = parseJson(text)
  const body = parsed ?? (text.slice(0, 500) || undefined)
  const code = stringField(parsed, 'code')
  const message = stringField(parsed, 'message')

  if (isRecord(parsed) && code !== undefined && NO_ROUTE_CODES.has(code)) return parsed

  if (code === 'TooBig') {
    throw directionsInputError(
      'The OSRM server refused this request as too large (TooBig): send fewer points per ' +
        'request, or raise its --max-viaroute-size / --max-table-size.',
      TOO_MANY_POINTS_ERROR_KEY,
      'RangeError',
    )
  }

  if (!response.ok) {
    throw failure(
      operation,
      `OsrmHttp${response.status}`,
      new OsrmApiError(
        `OSRM error ${response.status}${code ? ` ${code}` : ''}${message ? ` (${message})` : ''}`,
        { status: response.status, code, body },
      ),
    )
  }

  if (!isRecord(parsed)) {
    throw failure(
      operation,
      'OsrmInvalidResponse',
      new OsrmApiError('OSRM returned a body that is not a JSON object', {
        status: response.status,
        body,
      }),
    )
  }

  if (code !== 'Ok') {
    throw failure(
      operation,
      'OsrmUnexpectedCode',
      new OsrmApiError(
        `OSRM answered ${code ?? 'without a code'}${message ? ` (${message})` : ''}`,
        { status: response.status, code, body },
      ),
    )
  }
  return parsed
}
