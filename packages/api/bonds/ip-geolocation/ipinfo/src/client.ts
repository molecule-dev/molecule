/**
 * IPinfo HTTP client — a thin `fetch` wrapper around `GET /<ip>` and
 * `POST /batch`.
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

import type { IpinfoRequestOptions } from './types.js'
import { isRecord, resolveTimeout } from './util.js'

/** IPinfo's API base URL. Override with `IPINFO_BASE_URL`. */
export const IPINFO_DEFAULT_BASE_URL = 'https://ipinfo.io'

/** How long one single-address request may take before it is aborted, in milliseconds. */
export const IPINFO_TIMEOUT_MS = 10_000

/** How long one batch request may take before it is aborted, in milliseconds. */
export const IPINFO_BATCH_TIMEOUT_MS = 30_000

/** The most addresses IPinfo accepts in one `POST /batch` request. */
export const IPINFO_BATCH_LIMIT = 1000

/** The bond name reported to failure telemetry. */
const BOND = 'ip-geolocation-ipinfo'

/** A client operation, as reported to failure telemetry. */
type Operation = 'lookup' | 'lookupBatch'

/**
 * IPinfo gave no answer: a non-2xx response (an invalid token, an exhausted
 * quota, a rate limit), a network failure or timeout, or a body that is not a
 * JSON object.
 *
 * `status` is the HTTP status (`undefined` when no response arrived), `title`
 * is IPinfo's error title when the body carried one (e.g.
 * `'Rate limit exceeded'`), and `body` is the parsed response body.
 * Deliberately NOT tagged with `statusCode` / `errorKey`: the failure
 * describes OUR request to IPinfo, not the caller's request to the app, so the
 * API middleware must fall through to its generic 500 rather than echo, say,
 * IPinfo's 403 for a bad token.
 */
export class IpinfoApiError extends Error {
  /** HTTP status of the IPinfo response; `undefined` when none arrived. */
  readonly status: number | undefined
  /** IPinfo's error title from the body, when present. */
  readonly title: string | undefined
  /** The parsed response body (or the start of a non-JSON one), when a response arrived. */
  readonly body: unknown

  /**
   * Builds the error for an IPinfo request that produced no answer.
   * @param message - What went wrong.
   * @param details - The response status, error title, body, and underlying cause.
   * @param details.status - HTTP status of the response, if one arrived.
   * @param details.title - IPinfo's error title, if the body carried one.
   * @param details.body - The parsed response body, if one arrived.
   * @param details.cause - The underlying error (a network failure or timeout).
   */
  constructor(
    message: string,
    details: { status?: number; title?: string; body?: unknown; cause?: unknown } = {},
  ) {
    super(message, details.cause === undefined ? undefined : { cause: details.cause })
    this.name = 'IpinfoApiError'
    this.status = details.status
    this.title = details.title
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
 * Reads IPinfo's error title from an error body: `{ error: { title } }`, or
 * `{ error: '…' }` from older endpoints.
 * @param parsed - The parsed response body.
 * @returns The title, or `undefined` when the body carries none.
 */
const errorTitle = (parsed: unknown): string | undefined => {
  if (!isRecord(parsed)) return undefined
  const { error } = parsed
  if (typeof error === 'string' && error !== '') return error.slice(0, 200)
  if (isRecord(error) && typeof error.title === 'string' && error.title !== '') {
    return error.title.slice(0, 200)
  }
  return undefined
}

/**
 * Reports a failure class to bond telemetry. Only class-stable facts are
 * reported — never an address, the token, or a response body.
 * @param operation - The client operation that failed.
 * @param name - The failure class (e.g. `IpinfoHttp429`, `IpinfoTimeout`).
 * @param detail - IPinfo's error title, when there is one.
 */
const report = (operation: Operation, name: string, detail?: string): void => {
  trackBondFailure({
    bond: BOND,
    operation,
    error: { name },
    ...(detail === undefined ? {} : { detail }),
  })
}

/**
 * Reports a no-answer failure and hands the error back to be thrown.
 * @param operation - The client operation that failed.
 * @param name - The failure class.
 * @param error - The error about to be thrown.
 * @returns The same error.
 */
const failure = (operation: Operation, name: string, error: IpinfoApiError): IpinfoApiError => {
  report(operation, name, error.title)
  return error
}

/**
 * Reads `IPINFO_TOKEN` (on each call, so a secret resolved into `process.env`
 * after import is used), trimmed of the stray whitespace or newline a secret
 * file often carries.
 *
 * @returns The token.
 * @throws {Error} A tagged config-missing error (503, `config.notConfigured`)
 *   naming `IPINFO_TOKEN` when it is not set.
 */
export const requireIpinfoToken = (): string => {
  const token = process.env.IPINFO_TOKEN?.trim()
  if (!token) throw configNotConfiguredError('IPINFO_TOKEN', 'IP geolocation')
  return token
}

/**
 * Resolves the API base URL from the environment on each call, trimming any
 * trailing slash.
 * @returns The base URL without a trailing slash.
 * @throws {Error} When `IPINFO_BASE_URL` is not a plain http(s) URL.
 */
const resolveBaseUrl = (): string => {
  const raw = (process.env.IPINFO_BASE_URL || IPINFO_DEFAULT_BASE_URL).trim().replace(/\/+$/, '')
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
      'IPINFO_BASE_URL must be an http(s) URL with no query, fragment or credentials ' +
        `(e.g. ${IPINFO_DEFAULT_BASE_URL}); unset it to use IPinfo directly.`,
    )
  }
  return raw
}

/**
 * Asserts that a value is exactly one canonical IPv4 / IPv6 address before it
 * goes into a URL path or batch entry. Validation happens HERE, at the point
 * of use, so no caller can smuggle a path (`../me`), query
 * (`8.8.8.8?token=…`) or IPinfo field selector (`8.8.8.8/org`) into a request.
 * @param ip - The address.
 * @throws {TypeError} When `ip` is anything else.
 */
const assertIp = (ip: string): void => {
  if (typeof ip !== 'string' || !/^[0-9A-Fa-f.:]+$/.test(ip) || isIP(ip) === 0) {
    throw new TypeError(
      'IPinfo lookups take one IPv4 or IPv6 address; canonicalize input with normalizeIp() ' +
        'from @molecule/api-ip-geolocation first.',
    )
  }
}

/**
 * Sends one authenticated request to IPinfo and returns the JSON object it answered.
 * @param operation - The client operation (for telemetry).
 * @param path - The path after the base URL, starting with `/`.
 * @param init - The method, and the JSON body for a POST.
 * @param init.method - The HTTP method.
 * @param init.body - The serialized JSON body, for a POST.
 * @param timeoutMs - How long the request may take.
 * @returns The parsed JSON object.
 * @throws {Error} A tagged config-missing error when `IPINFO_TOKEN` is not set.
 * @throws {IpinfoApiError} When IPinfo gave no answer.
 */
const request = async (
  operation: Operation,
  path: string,
  init: { method: 'GET' | 'POST'; body?: string },
  timeoutMs: number,
): Promise<Record<string, unknown>> => {
  const token = requireIpinfoToken()
  const url = `${resolveBaseUrl()}${path}`

  let response: Response
  let text: string
  try {
    response = await fetch(url, {
      method: init.method,
      redirect: 'error',
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${token}`,
        ...(init.body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      ...(init.body === undefined ? {} : { body: init.body }),
      signal: AbortSignal.timeout(timeoutMs),
    })
    text = await response.text()
  } catch (error) {
    const timedOut = isRecord(error) && error.name === 'TimeoutError'
    throw failure(
      operation,
      timedOut ? 'IpinfoTimeout' : 'IpinfoNetworkError',
      new IpinfoApiError(
        timedOut
          ? `IPinfo request timed out after ${timeoutMs} ms`
          : 'IPinfo request failed before a response arrived',
        { cause: error },
      ),
    )
  }

  const parsed = parseJson(text)
  const body = parsed ?? (text.slice(0, 500) || undefined)

  if (!response.ok) {
    const title = errorTitle(parsed)
    throw failure(
      operation,
      `IpinfoHttp${response.status}`,
      new IpinfoApiError(`IPinfo API error ${response.status}${title ? ` (${title})` : ''}`, {
        status: response.status,
        title,
        body,
      }),
    )
  }

  if (!isRecord(parsed)) {
    throw failure(
      operation,
      'IpinfoInvalidResponse',
      new IpinfoApiError('IPinfo returned a body that is not a JSON object', {
        status: response.status,
        body,
      }),
    )
  }
  return parsed
}

/**
 * Fetches IPinfo's record for one address (`GET /<ip>`).
 *
 * @param ip - One canonical IPv4 / IPv6 address (see `normalizeIp()`).
 * @param options - Request options.
 * @returns IPinfo's JSON record (`{ ip, city, region, country, loc, org, postal, timezone, … }`,
 *   or `{ ip, bogon: true }`).
 * @throws {TypeError} When `ip` is not exactly one IP address.
 * @throws {Error} A tagged config-missing error when `IPINFO_TOKEN` is not set.
 * @throws {IpinfoApiError} When IPinfo gave no answer.
 */
export async function fetchIpinfo(
  ip: string,
  options: IpinfoRequestOptions = {},
): Promise<Record<string, unknown>> {
  assertIp(ip)
  return request(
    'lookup',
    `/${ip}`,
    { method: 'GET' },
    resolveTimeout(options.timeoutMs, IPINFO_TIMEOUT_MS),
  )
}

/**
 * Fetches IPinfo's records for up to `IPINFO_BATCH_LIMIT` addresses in one
 * request (`POST /batch`).
 *
 * An address IPinfo answered without a record — missing from the response,
 * or an `{ error }` entry — maps to `null` and is reported to failure
 * telemetry (`IpinfoBatchEntryMissing` / `IpinfoBatchEntryError`); the rest of
 * the batch is still returned.
 *
 * @param ips - Distinct canonical IPv4 / IPv6 addresses (see `normalizeIp()`).
 * @param options - Request options.
 * @returns Each address mapped to IPinfo's JSON record, or `null`. `{}` for no addresses, with no request.
 * @throws {TypeError} When any entry is not exactly one IP address.
 * @throws {RangeError} When there are more than `IPINFO_BATCH_LIMIT` addresses.
 * @throws {Error} A tagged config-missing error when `IPINFO_TOKEN` is not set.
 * @throws {IpinfoApiError} When IPinfo gave no answer for the batch.
 */
export async function fetchIpinfoBatch(
  ips: readonly string[],
  options: IpinfoRequestOptions = {},
): Promise<Record<string, Record<string, unknown> | null>> {
  if (ips.length > IPINFO_BATCH_LIMIT) {
    throw new RangeError(
      `IPinfo accepts at most ${IPINFO_BATCH_LIMIT} addresses per batch, got ${ips.length}`,
    )
  }
  for (const ip of ips) assertIp(ip)
  const timeoutMs = resolveTimeout(options.timeoutMs, IPINFO_BATCH_TIMEOUT_MS)
  if (ips.length === 0) {
    requireIpinfoToken()
    return {}
  }

  const body = await request(
    'lookupBatch',
    '/batch',
    { method: 'POST', body: JSON.stringify(ips) },
    timeoutMs,
  )

  const records = new Map<string, Record<string, unknown> | null>()
  for (const ip of ips) {
    const entry = Object.hasOwn(body, ip) ? body[ip] : undefined
    if (isRecord(entry) && entry.error === undefined) {
      records.set(ip, entry)
    } else {
      report(
        'lookupBatch',
        entry === undefined ? 'IpinfoBatchEntryMissing' : 'IpinfoBatchEntryError',
        errorTitle(entry),
      )
      records.set(ip, null)
    }
  }
  return Object.fromEntries(records)
}
