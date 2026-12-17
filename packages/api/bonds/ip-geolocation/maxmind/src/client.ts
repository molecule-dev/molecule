/**
 * MaxMind HTTP client — a thin `fetch` wrapper around the GeoIP2 / GeoLite2
 * web services (`GET /geoip/v2.1/<endpoint>/<ip>`).
 *
 * @module
 */

import { isIP } from 'node:net'

// Side-effect import: registers this bond's secret definitions so the
// runtime registry is populated even when client.js is imported directly
// (not through the package barrel).
import './secrets.js'

import { trackBondFailure } from '@molecule/api-analytics'
import { configNotConfiguredError } from '@molecule/api-secrets'

import type {
  MaxMindAnswer,
  MaxMindEndpoint,
  MaxMindRequestOptions,
  MaxMindService,
} from './types.js'
import { isRecord, resolveTimeout } from './util.js'

/** The GeoIP2 Precision web services base URL — the default. Override with `MAXMIND_BASE_URL`. */
export const MAXMIND_DEFAULT_BASE_URL = 'https://geoip.maxmind.com'

/** The free GeoLite2 web services base URL (`country` and `city` only). */
export const MAXMIND_GEOLITE_BASE_URL = 'https://geolite.info'

/** MaxMind's sandbox base URL, which answers with test data. */
export const MAXMIND_SANDBOX_BASE_URL = 'https://sandbox.maxmind.com'

/** Every web service this bond can query. */
export const MAXMIND_ENDPOINTS: readonly MaxMindEndpoint[] = ['city', 'country', 'insights']

/** The web service queried when neither an option nor `MAXMIND_ENDPOINT` names one. */
export const MAXMIND_DEFAULT_ENDPOINT: MaxMindEndpoint = 'city'

/** How long one request may take before it is aborted, in milliseconds. */
export const MAXMIND_TIMEOUT_MS = 10_000

/** The API version path every web service lives under. */
const API_PATH = '/geoip/v2.1'

/** The GeoLite2 web services host, which has no `insights` service. */
const GEOLITE_HOST = 'geolite.info'

/** The bond name reported to failure telemetry. */
const BOND = 'ip-geolocation-maxmind'

/** MaxMind's machine-readable error codes (e.g. `INSUFFICIENT_FUNDS`). */
const ERROR_CODE = /^[A-Z][A-Z0-9_]{0,63}$/

/**
 * MaxMind gave no answer: a non-2xx response (invalid credentials, no
 * credits left, a service the account may not use, a rate limit), a network
 * failure or timeout, or a body that is not a JSON object.
 *
 * `status` is the HTTP status (`undefined` when no response arrived), `code`
 * is MaxMind's machine-readable error code when the body carried one (e.g.
 * `'AUTHORIZATION_INVALID'`, `'INSUFFICIENT_FUNDS'`), and `body` is the
 * parsed response body. The message names the status and code only —
 * MaxMind's human-readable error can quote the address, which is personal
 * data. Deliberately NOT tagged with `statusCode` / `errorKey`: the failure
 * describes OUR request to MaxMind, not the caller's request to the app, so
 * the API middleware must fall through to its generic 500 rather than echo,
 * say, MaxMind's 401 for bad credentials.
 */
export class MaxMindApiError extends Error {
  /** HTTP status of the MaxMind response; `undefined` when none arrived. */
  readonly status: number | undefined
  /** MaxMind's error code from the body, when present. */
  readonly code: string | undefined
  /** The parsed response body (or the start of a non-JSON one), when a response arrived. */
  readonly body: unknown

  /**
   * Builds the error for a MaxMind request that produced no answer.
   * @param message - What went wrong.
   * @param details - The response status, error code, body, and underlying cause.
   * @param details.status - HTTP status of the response, if one arrived.
   * @param details.code - MaxMind's error code, if the body carried one.
   * @param details.body - The parsed response body, if one arrived.
   * @param details.cause - The underlying error (a network failure or timeout).
   */
  constructor(
    message: string,
    details: { status?: number; code?: string; body?: unknown; cause?: unknown } = {},
  ) {
    super(message, details.cause === undefined ? undefined : { cause: details.cause })
    this.name = 'MaxMindApiError'
    this.status = details.status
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
 * Reads MaxMind's error code from an error body (`{ code, error }`).
 * @param parsed - The parsed response body.
 * @returns The code (e.g. `'IP_ADDRESS_NOT_FOUND'`), or `undefined` when the
 *   body carries none — or something that is not a MaxMind code, such as a
 *   proxy's free text.
 */
const errorCode = (parsed: unknown): string | undefined => {
  if (!isRecord(parsed)) return undefined
  const { code } = parsed
  return typeof code === 'string' && ERROR_CODE.test(code) ? code : undefined
}

/**
 * Reports a failure class to bond telemetry. Only class-stable facts are
 * reported — never an address, the credentials, or a response body.
 * @param name - The failure class (e.g. `MaxMindHttp402`, `MaxMindTimeout`).
 * @param detail - MaxMind's error code, when there is one.
 */
const report = (name: string, detail?: string): void => {
  trackBondFailure({
    bond: BOND,
    operation: 'lookup',
    error: { name },
    ...(detail === undefined ? {} : { detail }),
  })
}

/**
 * Reports a no-answer failure and hands the error back to be thrown.
 * @param name - The failure class.
 * @param error - The error about to be thrown.
 * @returns The same error.
 */
const failure = (name: string, error: MaxMindApiError): MaxMindApiError => {
  report(name, error.code)
  return error
}

/**
 * Reads `MAXMIND_ACCOUNT_ID` and `MAXMIND_LICENSE_KEY` (on each call, so
 * secrets resolved into `process.env` after import are used), trimmed of the
 * stray whitespace or newline a secret file often carries.
 *
 * @returns The account ID and license key.
 * @throws {Error} A tagged config-missing error (503, `config.notConfigured`)
 *   naming the variable that is not set.
 * @throws {Error} When `MAXMIND_ACCOUNT_ID` is not a number (the value is
 *   never echoed: a license key pasted there by mistake must not reach a log).
 */
export const requireMaxMindCredentials = (): { accountId: string; licenseKey: string } => {
  const accountId = process.env.MAXMIND_ACCOUNT_ID?.trim()
  if (!accountId) throw configNotConfiguredError('MAXMIND_ACCOUNT_ID', 'IP geolocation')
  const licenseKey = process.env.MAXMIND_LICENSE_KEY?.trim()
  if (!licenseKey) throw configNotConfiguredError('MAXMIND_LICENSE_KEY', 'IP geolocation')
  if (!/^\d{1,20}$/.test(accountId)) {
    throw new Error(
      'MAXMIND_ACCOUNT_ID must be your numeric MaxMind account ID (maxmind.com → Account → ' +
        'Manage License Keys), not the license key or an email address.',
    )
  }
  return { accountId, licenseKey }
}

/**
 * Checks an endpoint name against the services this bond can query.
 * @param value - The candidate.
 * @returns Whether it is a `MaxMindEndpoint`.
 */
const isEndpoint = (value: unknown): value is MaxMindEndpoint =>
  typeof value === 'string' && (MAXMIND_ENDPOINTS as readonly string[]).includes(value)

/**
 * Asserts that an endpoint passed in code is one this bond can query.
 * @param endpoint - The endpoint option.
 * @throws {RangeError} When it is not `'city'`, `'country'` or `'insights'`.
 */
export const assertMaxMindEndpoint = (endpoint: unknown): void => {
  if (!isEndpoint(endpoint)) {
    throw new RangeError(
      `endpoint must be one of ${MAXMIND_ENDPOINTS.join(', ')}, got ${JSON.stringify(endpoint)}`,
    )
  }
}

/**
 * Resolves the web service base URL from `MAXMIND_BASE_URL`, trimming any
 * trailing slash.
 * @returns The base URL and its parsed form.
 * @throws {Error} When `MAXMIND_BASE_URL` is not a plain http(s) URL.
 */
const resolveBaseUrl = (): { raw: string; url: URL } => {
  const raw = (process.env.MAXMIND_BASE_URL || MAXMIND_DEFAULT_BASE_URL).trim().replace(/\/+$/, '')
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
      'MAXMIND_BASE_URL must be an http(s) URL with no query, fragment or credentials ' +
        `(e.g. ${MAXMIND_DEFAULT_BASE_URL} or ${MAXMIND_GEOLITE_BASE_URL}); unset it to use GeoIP2 directly.`,
    )
  }
  return { raw, url }
}

/**
 * Resolves which web service a request goes to, reading `MAXMIND_ENDPOINT`
 * and `MAXMIND_BASE_URL` on each call.
 *
 * @param endpoint - An endpoint chosen in code; it wins over `MAXMIND_ENDPOINT`.
 * @returns The base URL and endpoint.
 * @throws {RangeError} When `endpoint` is given but not a `MaxMindEndpoint`.
 * @throws {Error} When `MAXMIND_ENDPOINT` or `MAXMIND_BASE_URL` is malformed,
 *   or when `insights` is asked of GeoLite2 (`geolite.info`), which has no
 *   Insights service.
 */
export const resolveMaxMindService = (endpoint?: MaxMindEndpoint): MaxMindService => {
  let resolved: MaxMindEndpoint
  if (endpoint === undefined) {
    const fromEnv = process.env.MAXMIND_ENDPOINT?.trim() || MAXMIND_DEFAULT_ENDPOINT
    if (!isEndpoint(fromEnv)) {
      throw new Error(
        `MAXMIND_ENDPOINT must be one of ${MAXMIND_ENDPOINTS.join(', ')} (lowercase); ` +
          `unset it to use ${MAXMIND_DEFAULT_ENDPOINT}.`,
      )
    }
    resolved = fromEnv
  } else {
    assertMaxMindEndpoint(endpoint)
    resolved = endpoint
  }

  const { raw, url } = resolveBaseUrl()
  if (resolved === 'insights' && url.hostname === GEOLITE_HOST) {
    throw new Error(
      'GeoLite2 web services (geolite.info) offer only the country and city endpoints: set ' +
        `MAXMIND_ENDPOINT to city or country, or MAXMIND_BASE_URL to ${MAXMIND_DEFAULT_BASE_URL} for Insights.`,
    )
  }
  return { baseUrl: raw, endpoint: resolved }
}

/**
 * Asserts that a value is exactly one canonical IPv4 / IPv6 address before it
 * goes into a URL path. Validation happens HERE, at the point of use, so no
 * caller can smuggle a path (`../country/8.8.8.8`), query (`8.8.8.8?x=…`) or
 * MaxMind's `me` (the server's own address) into a request.
 * @param ip - The address.
 * @throws {TypeError} When `ip` is anything else.
 */
const assertIp = (ip: string): void => {
  if (typeof ip !== 'string' || !/^[0-9A-Fa-f.:]+$/.test(ip) || isIP(ip) === 0) {
    throw new TypeError(
      'MaxMind lookups take one IPv4 or IPv6 address; canonicalize input with normalizeIp() ' +
        'from @molecule/api-ip-geolocation first.',
    )
  }
}

/**
 * Fetches MaxMind's answer for one address
 * (`GET <MAXMIND_BASE_URL>/geoip/v2.1/<endpoint>/<ip>`), authenticated with
 * HTTP Basic credentials, redirects refused.
 *
 * MaxMind's `IP_ADDRESS_NOT_FOUND` and `IP_ADDRESS_RESERVED` errors are
 * answers about the address, not failures, so they resolve
 * `{ kind: 'not-found' }` / `{ kind: 'reserved' }` without telemetry.
 *
 * @param ip - One canonical IPv4 / IPv6 address (see `normalizeIp()`).
 * @param options - The endpoint and timeout.
 * @returns MaxMind's answer.
 * @throws {TypeError} When `ip` is not exactly one IP address.
 * @throws {RangeError} When an option is out of range.
 * @throws {Error} A tagged config-missing error when `MAXMIND_ACCOUNT_ID` or
 *   `MAXMIND_LICENSE_KEY` is not set, or a plain one when the configuration is malformed.
 * @throws {MaxMindApiError} When MaxMind gave no answer.
 */
export async function fetchMaxMind(
  ip: string,
  options: MaxMindRequestOptions = {},
): Promise<MaxMindAnswer> {
  assertIp(ip)
  const timeoutMs = resolveTimeout(options.timeoutMs, MAXMIND_TIMEOUT_MS)
  const { accountId, licenseKey } = requireMaxMindCredentials()
  const { baseUrl, endpoint } = resolveMaxMindService(options.endpoint)
  const authorization = Buffer.from(`${accountId}:${licenseKey}`, 'utf8').toString('base64')

  let response: Response
  let text: string
  try {
    response = await fetch(`${baseUrl}${API_PATH}/${endpoint}/${ip}`, {
      method: 'GET',
      redirect: 'error',
      headers: {
        Accept: 'application/json',
        Authorization: `Basic ${authorization}`,
      },
      signal: AbortSignal.timeout(timeoutMs),
    })
    text = await response.text()
  } catch (error) {
    const timedOut = isRecord(error) && error.name === 'TimeoutError'
    throw failure(
      timedOut ? 'MaxMindTimeout' : 'MaxMindNetworkError',
      new MaxMindApiError(
        timedOut
          ? `MaxMind request timed out after ${timeoutMs} ms`
          : 'MaxMind request failed before a response arrived',
        { cause: error },
      ),
    )
  }

  const parsed = parseJson(text)
  const body = parsed ?? (text.slice(0, 500) || undefined)

  if (!response.ok) {
    const code = errorCode(parsed)
    if (response.status >= 400 && response.status < 500) {
      if (code === 'IP_ADDRESS_NOT_FOUND') return { kind: 'not-found' }
      if (code === 'IP_ADDRESS_RESERVED') return { kind: 'reserved' }
    }
    throw failure(
      `MaxMindHttp${response.status}`,
      new MaxMindApiError(`MaxMind API error ${response.status}${code ? ` (${code})` : ''}`, {
        status: response.status,
        code,
        body,
      }),
    )
  }

  if (!isRecord(parsed)) {
    throw failure(
      'MaxMindInvalidResponse',
      new MaxMindApiError('MaxMind returned a body that is not a JSON object', {
        status: response.status,
        body,
      }),
    )
  }
  return { kind: 'record', record: parsed }
}
