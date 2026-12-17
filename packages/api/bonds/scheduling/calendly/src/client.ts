/**
 * Calendly HTTP client — a thin `fetch` wrapper around the Calendly API v2,
 * plus keyset pagination and the cached current-user lookup.
 *
 * @module
 */

import { createHash } from 'node:crypto'

// Side-effect import: registers this bond's secret definitions so the
// runtime registry is populated even when client.js is imported directly
// (not through the package barrel).
import './secrets.js'

import { trackBondFailure } from '@molecule/api-analytics'
import { configNotConfiguredError } from '@molecule/api-secrets'

/**
 * Calendly's API base URL, which is also the origin of every Calendly
 * resource URI (`https://api.calendly.com/event_types/…`). Override the
 * request target with `CALENDLY_BASE_URL`; resource URIs keep this origin.
 */
export const CALENDLY_DEFAULT_BASE_URL = 'https://api.calendly.com'

/** How long one Calendly API call may take before it is aborted, in milliseconds. */
export const CALENDLY_TIMEOUT_MS = 15_000

/** Rows requested per page of a Calendly collection (Calendly's maximum `count`). */
export const CALENDLY_PAGE_SIZE = 100

/** The most pages one listing follows before it gives up (100 × 100 rows). */
export const CALENDLY_MAX_PAGES = 100

/** The bond name reported to failure telemetry. */
const TELEMETRY_BOND = 'scheduling-calendly'

/** How many resolved user URIs are kept before the cache is cleared. */
const USER_CACHE_LIMIT = 32

/**
 * Calendly gave no usable answer: a non-2xx response, a network failure or
 * timeout, or a body that is not what the endpoint documents.
 *
 * `status` is the HTTP status (`undefined` when no response arrived) and
 * `title` is Calendly's error title from the body when it carried one
 * (`Invalid Argument`, `Permission Denied`, `Resource Not Found`, …).
 * Deliberately NOT tagged with `statusCode` / `errorKey`: the failure
 * describes OUR request to Calendly, not the caller's request to the app, so
 * the API middleware must fall through to its generic 500 rather than echo it.
 */
export class CalendlyApiError extends Error {
  /** HTTP status of the Calendly response; `undefined` when none arrived. */
  readonly status: number | undefined
  /** Calendly's error title from the body (`title`), when present. */
  readonly title: string | undefined
  /** The provider operation that failed (e.g. `'createBooking'`). */
  readonly operation: string
  /** The parsed response body (or the start of a non-JSON one), when a response arrived. */
  readonly body: unknown
  /** Seconds Calendly asks to wait before retrying, on a 429 that reported it. */
  readonly retryAfterSeconds: number | undefined
  /**
   * Set when the failure happened AFTER Calendly created a booking (reading
   * it back failed): the booking exists under this uid — do not book again;
   * call `getBooking()` with it later.
   */
  readonly bookingUid: string | undefined

  /**
   * Builds the error for a Calendly call that produced no usable answer.
   * @param message - What went wrong.
   * @param details - The operation plus the response status, title, body and cause.
   * @param details.operation - The provider operation that failed.
   * @param details.status - HTTP status of the response, if one arrived.
   * @param details.title - Calendly's error title, if the body carried one.
   * @param details.body - The parsed response body, if one arrived.
   * @param details.retryAfterSeconds - Seconds to wait before retrying a rate-limited call.
   * @param details.bookingUid - The uid of a booking that was created before the failure.
   * @param details.cause - The underlying error (a network failure, timeout or failed read-back).
   */
  constructor(
    message: string,
    details: {
      operation: string
      status?: number
      title?: string
      body?: unknown
      retryAfterSeconds?: number
      bookingUid?: string
      cause?: unknown
    },
  ) {
    super(message, details.cause === undefined ? undefined : { cause: details.cause })
    this.name = 'CalendlyApiError'
    this.operation = details.operation
    this.status = details.status
    this.title = details.title
    this.body = details.body
    this.retryAfterSeconds = details.retryAfterSeconds
    this.bookingUid = details.bookingUid
  }
}

/** One Calendly API call. */
export interface CalendlyRequest {
  /** The provider operation making the call, for errors and telemetry. */
  operation: string
  /** HTTP method. */
  method: 'GET' | 'POST'
  /** The path below the base URL, starting with `/`, with every segment already encoded. */
  path: string
  /** Query parameters; `undefined` values are left out. */
  query?: Record<string, string | undefined>
  /** JSON request body. */
  body?: unknown
  /**
   * Non-2xx statuses handed back to the caller instead of thrown (e.g. `404`
   * for a getter that resolves `null`). The caller reports them itself when
   * they turn out to be failures (see {@link httpError}).
   */
  accept?: readonly number[]
}

/** The answer to one Calendly API call. */
export interface CalendlyResponse {
  /** HTTP status. */
  status: number
  /** The parsed JSON body; `undefined` for an empty or non-JSON body. */
  body: unknown
  /** The raw response text (kept so an accepted status can still become an error). */
  text: string
  /** The response headers (rate-limit headers are read from here). */
  headers: Headers
}

/**
 * Whether a value is a non-null, non-array object (a JSON object on the wire).
 * @param value - The parsed value.
 * @returns `true` for an object.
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
 * Reads a non-empty string property from an object.
 * @param value - The object.
 * @param key - The property to read.
 * @returns The string, or `undefined` when it is absent, empty or not a string.
 */
export const stringOf = (value: unknown, key: string): string | undefined => {
  if (!isRecord(value)) return undefined
  const field = value[key]
  return typeof field === 'string' && field !== '' ? field : undefined
}

/**
 * Resolves the API base URL from the environment on each call (late secrets
 * resolution is honored), trimming any trailing slash.
 * @returns The base URL without a trailing slash.
 */
const resolveBaseUrl = (): string =>
  (process.env.CALENDLY_BASE_URL || CALENDLY_DEFAULT_BASE_URL).replace(/\/+$/, '')

/**
 * Reports a failure to bond telemetry and hands the error back to be thrown.
 * Only class-stable facts are reported — never the token, an invitee's
 * details or Calendly's message text.
 * @param name - The failure class (e.g. `CalendlyHttp429`, `CalendlyTimeout`).
 * @param error - The error about to be thrown.
 * @returns The same error.
 */
export const failure = (name: string, error: CalendlyApiError): CalendlyApiError => {
  trackBondFailure({
    bond: TELEMETRY_BOND,
    operation: error.operation,
    error: { name },
    ...(error.title ? { detail: error.title } : {}),
  })
  return error
}

/**
 * Builds (and reports) the error for a 2xx response whose body is not what
 * the endpoint documents.
 * @param operation - The provider operation.
 * @param response - The response that could not be read.
 * @param what - What the body should have been (for the message).
 * @returns The error to throw.
 */
export const invalidResponse = (
  operation: string,
  response: Pick<CalendlyResponse, 'status' | 'body'>,
  what: string,
): CalendlyApiError =>
  failure(
    'CalendlyInvalidResponse',
    new CalendlyApiError(`Calendly ${operation} returned a body that is not ${what}`, {
      operation,
      status: response.status,
      body: response.body,
    }),
  )

/**
 * Reads how long Calendly asks a rate-limited caller to wait: `Retry-After`
 * when present, else `X-RateLimit-Reset` (both in seconds).
 * @param response - The 429 response.
 * @returns The seconds to wait, or `undefined` when neither header is a number.
 */
const retryAfterOf = (response: CalendlyResponse): number | undefined => {
  if (response.status !== 429) return undefined
  for (const header of ['retry-after', 'x-ratelimit-reset']) {
    const value = response.headers.get(header)
    if (value !== null && /^\d+$/.test(value.trim())) return Number(value.trim())
  }
  return undefined
}

/**
 * Formats Calendly's `details` list (`[{ parameter, message }]`) for an error message.
 * @param details - The body's `details` value.
 * @returns ` (parameter: message; …)` for up to three entries, or `''`.
 */
const detailsText = (details: unknown): string => {
  if (!Array.isArray(details)) return ''
  const parts = details
    .slice(0, 3)
    .map((detail) => {
      const message = stringOf(detail, 'message')
      const parameter = stringOf(detail, 'parameter')
      return message ? (parameter ? `${parameter}: ${message}` : message) : undefined
    })
    .filter((part) => part !== undefined)
  return parts.length > 0 ? ` (${parts.join('; ')})` : ''
}

/**
 * Builds (and reports) the error for a non-2xx Calendly response. Calendly's
 * error body is `{ title, message, details: [{ parameter, message }] }`.
 * @param operation - The provider operation.
 * @param response - The non-2xx response.
 * @returns The error to throw.
 */
export const httpError = (operation: string, response: CalendlyResponse): CalendlyApiError => {
  const title = stringOf(response.body, 'title')
  const message = stringOf(response.body, 'message')
  const details = isRecord(response.body) ? detailsText(response.body.details) : ''
  const calendlyText = `${message ?? ''}${details}`.trim()
  const retryAfterSeconds = retryAfterOf(response)
  return failure(
    `CalendlyHttp${response.status}`,
    new CalendlyApiError(
      `Calendly API error ${response.status}${title ? ` (${title})` : ''} during ${operation}` +
        `${calendlyText ? `: ${calendlyText.slice(0, 500)}` : ''}`,
      {
        operation,
        status: response.status,
        title,
        body: response.body ?? (response.text.slice(0, 500) || undefined),
        ...(retryAfterSeconds === undefined ? {} : { retryAfterSeconds }),
      },
    ),
  )
}

/**
 * Reads the access token from the environment.
 * @returns The token.
 * @throws {Error} A tagged config-missing error when `CALENDLY_ACCESS_TOKEN` is not set.
 */
const requireToken = (): string => {
  const token = process.env.CALENDLY_ACCESS_TOKEN
  if (!token) {
    // Tagged config-missing error → clean 503 + 'config.notConfigured'
    // instead of every call failing with Calendly's 401.
    throw configNotConfiguredError('CALENDLY_ACCESS_TOKEN', 'Scheduling')
  }
  return token
}

/**
 * Calls the Calendly API v2.
 *
 * The environment is read INSIDE the call — never at import time — so a
 * `CALENDLY_ACCESS_TOKEN` / `CALENDLY_BASE_URL` resolved into `process.env`
 * after this module is imported is the value used on the next call.
 * Redirects are refused (`redirect: 'error'`) so the bearer token is never
 * replayed to another host.
 *
 * @param request - The method, path, query, body and accepted non-2xx statuses.
 * @returns The status, parsed body, raw text and headers of a 2xx (or accepted) response.
 * @throws {Error} A tagged config-missing error when `CALENDLY_ACCESS_TOKEN` is not set.
 * @throws {CalendlyApiError} For any other non-2xx response, a network failure or a timeout.
 */
export async function calendlyRequest(request: CalendlyRequest): Promise<CalendlyResponse> {
  const token = requireToken()

  const query = new URLSearchParams()
  for (const [key, value] of Object.entries(request.query ?? {})) {
    if (value !== undefined) query.set(key, value)
  }
  const search = query.toString()
  const url = `${resolveBaseUrl()}${request.path}${search ? `?${search}` : ''}`

  const headers: Record<string, string> = {
    Accept: 'application/json',
    Authorization: `Bearer ${token}`,
  }
  if (request.body !== undefined) headers['Content-Type'] = 'application/json'

  let response: Response
  let text: string
  try {
    response = await fetch(url, {
      method: request.method,
      redirect: 'error',
      headers,
      ...(request.body === undefined ? {} : { body: JSON.stringify(request.body) }),
      signal: AbortSignal.timeout(CALENDLY_TIMEOUT_MS),
    })
    text = await response.text()
  } catch (error) {
    const timedOut = isRecord(error) && error.name === 'TimeoutError'
    throw failure(
      timedOut ? 'CalendlyTimeout' : 'CalendlyNetworkError',
      new CalendlyApiError(
        timedOut
          ? `Calendly ${request.operation} timed out after ${CALENDLY_TIMEOUT_MS} ms`
          : `Calendly ${request.operation} request failed before a response arrived`,
        { operation: request.operation, cause: error },
      ),
    )
  }

  const result: CalendlyResponse = {
    status: response.status,
    body: parseJson(text),
    text,
    headers: response.headers,
  }
  if (response.ok || request.accept?.includes(response.status)) return result
  throw httpError(request.operation, result)
}

/**
 * Reads the `resource` object of a single-resource Calendly response
 * (`{ resource: { … } }`).
 * @param operation - The provider operation.
 * @param response - The 2xx response.
 * @param what - What the resource is (for the message).
 * @returns The resource object.
 * @throws {CalendlyApiError} When the body has no `resource` object.
 */
export const resourceOf = (
  operation: string,
  response: CalendlyResponse,
  what: string,
): Record<string, unknown> => {
  const resource = isRecord(response.body) ? response.body.resource : undefined
  if (!isRecord(resource)) throw invalidResponse(operation, response, `a Calendly ${what} resource`)
  return resource
}

/**
 * Reads every item of a paginated Calendly collection by following
 * `pagination.next_page_token` against the configured base URL (never the
 * `next_page` URL from the body, so the token only goes where
 * `CALENDLY_BASE_URL` points).
 * @param request - The first page's request (`count` and `page_token` are set here).
 * @returns Every item of every page, in order.
 * @throws {CalendlyApiError} When a page is not a collection, or there are more than
 *   {@link CALENDLY_MAX_PAGES} pages.
 */
export async function calendlyCollection(request: CalendlyRequest): Promise<unknown[]> {
  const items: unknown[] = []
  let pageToken: string | undefined
  for (let page = 0; page < CALENDLY_MAX_PAGES; page += 1) {
    const response = await calendlyRequest({
      ...request,
      query: { ...request.query, count: String(CALENDLY_PAGE_SIZE), page_token: pageToken },
    })
    const collection = isRecord(response.body) ? response.body.collection : undefined
    if (!Array.isArray(collection)) {
      throw invalidResponse(
        request.operation,
        response,
        'a Calendly { collection, pagination } list',
      )
    }
    items.push(...collection)
    const pagination = isRecord(response.body) ? response.body.pagination : undefined
    pageToken = stringOf(pagination, 'next_page_token')
    if (pageToken === undefined) return items
  }
  throw failure(
    'CalendlyTooManyPages',
    new CalendlyApiError(
      `Calendly ${request.operation} returned more than ${CALENDLY_MAX_PAGES} pages; stopped listing`,
      { operation: request.operation },
    ),
  )
}

/** Resolved user URIs, keyed by a hash of the base URL and token. */
const userUriCache = new Map<string, Promise<string>>()

/** A Calendly user URI: `https://<host>/users/<uuid>`. */
const USER_URI = /^https:\/\/[^/\s]+\/users\/[A-Za-z0-9_-]+$/

/**
 * Resolves the Calendly user whose event types are listed:
 * `CALENDLY_USER_URI` when set, else the token owner from `GET /users/me`
 * (looked up once per token and base URL; a failed lookup is not cached).
 * @param operation - The provider operation needing the user, for errors and telemetry.
 * @returns The user URI.
 * @throws {Error} When `CALENDLY_USER_URI` is set but is not a Calendly user URI.
 * @throws {CalendlyApiError} When `GET /users/me` fails or returns no user URI.
 */
export async function resolveUserUri(operation: string): Promise<string> {
  const configured = process.env.CALENDLY_USER_URI
  if (configured) {
    if (!USER_URI.test(configured)) {
      throw new Error(
        `CALENDLY_USER_URI must be a Calendly user URI such as ` +
          `'https://api.calendly.com/users/AAAAAAAAAAAAAAAA' (the uri of GET /users/me), not ` +
          `${JSON.stringify(configured)} — or leave it unset to use the token owner`,
      )
    }
    return configured
  }

  const key = createHash('sha256').update(`${resolveBaseUrl()}\n${requireToken()}`).digest('hex')
  const cached = userUriCache.get(key)
  if (cached) return cached

  const lookup = (async () => {
    const response = await calendlyRequest({ operation, method: 'GET', path: '/users/me' })
    const uri = stringOf(resourceOf(operation, response, 'user'), 'uri')
    if (!uri) throw invalidResponse(operation, response, 'a Calendly user with a uri')
    return uri
  })()
  if (userUriCache.size >= USER_CACHE_LIMIT) userUriCache.clear()
  userUriCache.set(key, lookup)
  try {
    return await lookup
  } catch (error) {
    if (userUriCache.get(key) === lookup) userUriCache.delete(key)
    throw error
  }
}
