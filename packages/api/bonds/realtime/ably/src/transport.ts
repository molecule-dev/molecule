/**
 * Ably HTTP client — a thin `fetch` wrapper around the Ably REST API.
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
  AblyErrorBody,
  AblyKey,
  AblyRealtimeConfig,
  AblyRequest,
  AblyResponse,
} from './types.js'

/** Ably's REST API base URL. Override with `ABLY_BASE_URL`. */
export const ABLY_DEFAULT_BASE_URL = 'https://rest.ably.io'

/** The Ably REST API version every request asks for (`X-Ably-Version`). */
export const ABLY_API_VERSION = '1.2'

/** How long one HTTP request may take before it is aborted, in milliseconds. */
export const ABLY_DEFAULT_REQUEST_TIMEOUT_MS = 30_000

/** This bond's id in `bond.failure` telemetry. */
const BOND = 'realtime-ably'

/**
 * A non-2xx response from the Ably API.
 *
 * `status` is the HTTP status, `code` is Ably's numeric error code (for
 * example `40160` for a missing capability, `40101` for bad credentials) when
 * the response carried one, and `body` is the parsed `error` object.
 * Deliberately NOT tagged with `statusCode` / `errorKey`: Ably's status
 * describes OUR request to Ably (a 401 is a bad key, a 403 a key without the
 * capability), not the caller's request to the app, so the API middleware must
 * fall through to its generic 500 rather than echo it.
 */
export class AblyApiError extends Error {
  /** HTTP status of the Ably response. */
  readonly status: number
  /** Ably's numeric error code, when present. */
  readonly code: number | undefined
  /** The parsed `error` object, when the response carried one. */
  readonly body: AblyErrorBody | undefined

  /**
   * Builds the error from a non-2xx Ably response.
   * @param status - HTTP status of the response.
   * @param body - The parsed `error` object, if the response carried one.
   * @param rawBody - The raw response text (used in the message when there was no `error` object).
   */
  constructor(status: number, body: AblyErrorBody | undefined, rawBody: string) {
    const detail = body?.message ?? (rawBody.trim() || 'no response body')
    super(`Ably API error ${status}${body?.code ? ` (${body.code})` : ''}: ${detail}`)
    this.name = 'AblyApiError'
    this.status = status
    this.code = body?.code
    this.body = body
  }
}

/**
 * Whether a value is a JSON object on the wire (not an array, not `null`).
 * @param value - The parsed value.
 * @returns `true` for a plain object.
 */
export const isAblyRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * Parses text as JSON, tolerating an empty or non-JSON body.
 * @param text - The raw text.
 * @returns The parsed value, or `undefined` when the text is empty or not JSON.
 */
export const parseAblyJson = (text: string): unknown => {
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
 * Narrows an error response to Ably's `error` object, falling back to the
 * `X-Ably-ErrorCode` / `X-Ably-ErrorMessage` headers Ably sends alongside it.
 * @param parsed - The parsed response body.
 * @param headers - The response headers.
 * @returns The error body, or `undefined` when neither the body nor the headers described the error.
 */
const toErrorBody = (parsed: unknown, headers: Headers): AblyErrorBody | undefined => {
  const error = isAblyRecord(parsed) && isAblyRecord(parsed.error) ? parsed.error : {}
  const headerCode = Number(headers.get('x-ably-errorcode'))
  const code = typeof error.code === 'number' ? error.code : headerCode > 0 ? headerCode : undefined
  const message =
    typeof error.message === 'string'
      ? error.message
      : (headers.get('x-ably-errormessage') ?? undefined)
  if (code === undefined && message === undefined) return undefined
  return {
    ...(code !== undefined ? { code } : {}),
    ...(typeof error.statusCode === 'number' ? { statusCode: error.statusCode } : {}),
    ...(message !== undefined ? { message } : {}),
    ...(typeof error.href === 'string' ? { href: error.href } : {}),
  }
}

/**
 * Reads the Ably API key on each call, so a key resolved into `process.env`
 * after this module is imported (a secrets bond resolving at startup) is the
 * one used, and splits it into its public name and its secret.
 *
 * @param config - Provider options; `apiKey` takes precedence over `ABLY_API_KEY`.
 * @returns The key, its name (`<app ID>.<key ID>`) and its secret.
 * @throws {Error} The tagged `config.notConfigured` error when no key is set, or a plain error when the value is not an Ably API key.
 */
export const resolveAblyKey = (config?: Pick<AblyRealtimeConfig, 'apiKey'>): AblyKey => {
  const key = (config?.apiKey || process.env.ABLY_API_KEY)?.trim()
  if (!key) {
    // Tagged config-missing error → clean 503 + 'config.notConfigured'
    // instead of an opaque Ably 401 from an unauthenticated request.
    throw configNotConfiguredError('ABLY_API_KEY', 'realtime messaging')
  }
  const separator = key.indexOf(':')
  const keyName = separator === -1 ? '' : key.slice(0, separator)
  const keySecret = separator === -1 ? '' : key.slice(separator + 1)
  // The key name becomes part of the request path, so only the characters
  // Ably issues are accepted. The message never repeats the value.
  if (!/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(keyName) || !keySecret) {
    throw new Error(
      'ABLY_API_KEY is not an Ably API key (expected "<app ID>.<key ID>:<key secret>").',
    )
  }
  return { key, keyName, keySecret }
}

/**
 * Resolves the API base URL on each call (late secrets resolution is
 * honored), trimming any trailing slash.
 * @param config - Provider options; `baseUrl` takes precedence over `ABLY_BASE_URL`.
 * @returns The base URL without a trailing slash.
 */
const resolveBaseUrl = (config?: Pick<AblyRealtimeConfig, 'baseUrl'>): string =>
  (config?.baseUrl || process.env.ABLY_BASE_URL || ABLY_DEFAULT_BASE_URL).replace(/\/+$/, '')

/**
 * Builds the URL of a request.
 * @param config - Provider options.
 * @param request - The request.
 * @returns The absolute URL, with every defined query parameter.
 */
const requestUrl = (config: AblyRealtimeConfig | undefined, request: AblyRequest): string => {
  const query = new URLSearchParams()
  for (const [name, value] of Object.entries(request.query ?? {})) {
    if (value !== undefined) query.set(name, String(value))
  }
  const search = query.toString()
  return `${resolveBaseUrl(config)}${request.path}${search ? `?${search}` : ''}`
}

/**
 * Finds the `rel="next"` link of a paginated response. Ably sends relative
 * links, which are read relative to the URL that was requested.
 * @param headers - The response headers.
 * @param url - The URL that was requested.
 * @returns The absolute URL of the next page, or `undefined` on the last page.
 * @throws {Error} When the link points at another origin: following it would send the API key there.
 */
const nextPageUrl = (headers: Headers, url: string): string | undefined => {
  const link = headers.get('link')
  if (!link) return undefined
  for (const [, target, rel] of link.matchAll(/<([^>]+)>\s*;\s*rel="?([a-z]+)"?/g)) {
    if (rel !== 'next' || !target) continue
    const next = new URL(target, url)
    if (next.origin !== new URL(url).origin) {
      throw new Error('Ably returned a pagination link to another origin. It was not followed.')
    }
    return next.toString()
  }
  return undefined
}

/**
 * Sends one request and reads its JSON response.
 * @param config - Provider options.
 * @param request - The request to send.
 * @param url - An absolute URL to request instead of the one `request` describes (a next-page link).
 * @returns The response status, parsed body and next-page link.
 */
async function send(
  config: AblyRealtimeConfig | undefined,
  request: AblyRequest,
  url = requestUrl(config, request),
): Promise<AblyResponse> {
  const hasBody = request.body !== undefined
  const headers: Record<string, string> = {
    Accept: 'application/json',
    'X-Ably-Version': ABLY_API_VERSION,
  }
  if (request.auth === 'basic') {
    const { key } = resolveAblyKey(config)
    headers.Authorization = `Basic ${Buffer.from(key, 'utf8').toString('base64')}`
  }
  if (hasBody) headers['Content-Type'] = 'application/json'

  const response = await fetch(url, {
    method: request.method,
    // A redirect would carry the API key to whatever host it names.
    redirect: 'error',
    signal: AbortSignal.timeout(config?.requestTimeoutMs ?? ABLY_DEFAULT_REQUEST_TIMEOUT_MS),
    headers,
    ...(hasBody ? { body: JSON.stringify(request.body) } : {}),
  })

  const text = await response.text()
  const parsed = parseAblyJson(text)

  if (!response.ok) {
    throw new AblyApiError(response.status, toErrorBody(parsed, response.headers), text)
  }

  const next = nextPageUrl(response.headers, url)
  return { status: response.status, body: parsed, ...(next ? { next } : {}) }
}

/**
 * Names a failure for telemetry without recording its message.
 * @param error - The thrown value.
 * @returns A stable class name: the HTTP status, a timeout, a missing secret or anything else.
 */
const failureName = (error: unknown): string => {
  if (error instanceof AblyApiError) return `AblyHttp${error.status}`
  if (typeof error !== 'object' || error === null) return 'AblyError'
  const { name, errorKey } = error as { name?: unknown; errorKey?: unknown }
  if (name === 'TimeoutError' || name === 'AbortError') return 'AblyTimeout'
  if (errorKey === 'config.notConfigured') return 'AblyNotConfigured'
  return 'AblyError'
}

/**
 * Runs one provider operation and reports any failure (a missing secret, a
 * network error, a non-2xx response) with `trackBondFailure` before
 * rethrowing it.
 *
 * @param operation - The provider operation, recorded with the failure.
 * @param run - The work to do.
 * @returns Whatever `run` resolves to.
 */
export async function trackAblyOperation<T>(operation: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run()
  } catch (error) {
    trackBondFailure({ bond: BOND, operation, error: { name: failureName(error) } })
    throw error
  }
}

/**
 * Sends one request to the Ably REST API. The API key and the base URL are
 * read on EACH call, never at import time. Every failure is reported with
 * `trackBondFailure` and then thrown.
 *
 * @param config - Provider options, which take precedence over the environment.
 * @param request - The request to send.
 * @returns The response status and parsed JSON body.
 * @throws {AblyApiError} When Ably answers with a non-2xx status.
 */
export async function ablyRequest(
  config: AblyRealtimeConfig | undefined,
  request: AblyRequest,
): Promise<AblyResponse> {
  return trackAblyOperation(request.operation, () => send(config, request))
}

/**
 * Reads a paginated Ably list, following `rel="next"` links until the list
 * ends or `maxPages` pages were read.
 *
 * @param config - Provider options, which take precedence over the environment.
 * @param request - The request for the first page.
 * @param maxPages - The most pages to read.
 * @returns The items of every page read, and whether more pages were left unread.
 * @throws {AblyApiError} When Ably answers with a non-2xx status.
 */
export async function ablyList(
  config: AblyRealtimeConfig | undefined,
  request: AblyRequest,
  maxPages: number,
): Promise<{ items: unknown[]; truncated: boolean }> {
  return trackAblyOperation(request.operation, async () => {
    const items: unknown[] = []
    let page = await send(config, request)
    for (let read = 1; ; read++) {
      if (!Array.isArray(page.body)) {
        throw new Error('Ably returned a response that is not a JSON array.')
      }
      items.push(...(page.body as unknown[]))
      if (!page.next) return { items, truncated: false }
      if (read >= maxPages) return { items, truncated: true }
      page = await send(config, request, page.next)
    }
  })
}
