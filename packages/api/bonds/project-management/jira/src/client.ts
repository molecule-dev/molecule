/**
 * Jira Cloud REST client — a thin `fetch` wrapper around the v3 REST API.
 * Paths are built from checked, URL-encoded pieces; bodies are JSON.
 *
 * @module
 */

// Side-effect import: registers this bond's secret definitions so the
// runtime registry is populated even when client.js is imported directly
// (not through the package barrel).
import './secrets.js'

import { trackBondFailure } from '@molecule/api-analytics'

import { resolveJiraConfig } from './config.js'

/** How long one Jira API call may take before it is aborted, in milliseconds. */
export const JIRA_TIMEOUT_MS = 15_000

/** The bond name reported to failure telemetry. */
const TELEMETRY_BOND = 'project-management-jira'

/** The longest provider message copied into an error message. */
const MAX_MESSAGE_LEN = 300

/** The longest non-JSON body kept on an error. */
const MAX_BODY_EXCERPT = 500

/** A request path relative to the REST base: `/` then URL-safe or percent-encoded characters. */
const PATH_FORMAT = /^\/[A-Za-z0-9\-._~%/]*$/

/** The HTTP methods the client sends. */
export type JiraMethod = 'GET' | 'POST' | 'PUT' | 'DELETE'

/** One Jira REST call. */
export interface JiraRequest {
  /** The provider operation making the call, for errors and telemetry. */
  operation: string
  /** The HTTP method; defaults to `GET`. */
  method?: JiraMethod
  /**
   * The path under the REST base (`/rest/api/3`), e.g.
   * `/issue/${encodeURIComponent(id)}`. URL-encode every value you put in
   * it; empty, `.` and `..` segments are refused.
   */
  path: string
  /** Query parameters; `undefined` values are left out. */
  query?: Record<string, string | number | boolean | undefined>
  /** The JSON body, sent as `application/json`. */
  body?: unknown
  /**
   * Resolve `null` instead of throwing on HTTP 404 (used by getters and
   * idempotent deletes — Jira answers 404 both for a missing issue and for
   * one the account cannot see).
   */
  allowNotFound?: boolean
}

/**
 * Jira gave no usable answer: a non-2xx response, a network failure or
 * timeout, or a body that is not what the call expected.
 *
 * `errorMessages` and `fieldErrors` are Jira's own error lists
 * (`{ errorMessages: [...], errors: { field: message } }`). Deliberately NOT
 * tagged with `statusCode` / `errorKey`: the failure describes OUR request to
 * Jira, not the caller's request to the app, so the API middleware must fall
 * through to its generic 500 rather than echo it.
 */
export class JiraApiError extends Error {
  /** HTTP status of the Jira response; `undefined` when none arrived. */
  readonly status: number | undefined
  /** Jira's `errorMessages` (empty when the body had none). */
  readonly errorMessages: readonly string[]
  /** Jira's per-field `errors` (e.g. `{ summary: 'You must specify a summary of the issue.' }`). */
  readonly fieldErrors: Readonly<Record<string, string>>
  /** Seconds Jira asked us to wait (`Retry-After`), when it sent one. */
  readonly retryAfterSeconds: number | undefined
  /** The provider operation that failed (e.g. `'createIssue'`). */
  readonly operation: string
  /**
   * The id of an issue this call had already created before it failed
   * (`createIssue()` with a `stateId` it could not reach) — the issue exists.
   */
  readonly issueId: string | undefined
  /** The parsed response body (or the start of a non-JSON one), when a response arrived. */
  readonly body: unknown

  /**
   * Builds the error for a Jira call that produced no usable answer.
   * @param message - What went wrong.
   * @param details - The operation plus whatever the response carried.
   * @param details.operation - The provider operation that failed.
   * @param details.status - HTTP status of the response, if one arrived.
   * @param details.errorMessages - Jira's `errorMessages`, if the body had any.
   * @param details.fieldErrors - Jira's per-field `errors`, if the body had any.
   * @param details.retryAfterSeconds - The `Retry-After` delay, if Jira sent one.
   * @param details.issueId - The id of an issue the call already created.
   * @param details.body - The parsed response body, if one arrived.
   * @param details.cause - The underlying error (a network failure, a timeout, an earlier error).
   */
  constructor(
    message: string,
    details: {
      operation: string
      status?: number
      errorMessages?: readonly string[]
      fieldErrors?: Readonly<Record<string, string>>
      retryAfterSeconds?: number
      issueId?: string
      body?: unknown
      cause?: unknown
    },
  ) {
    super(message, details.cause === undefined ? undefined : { cause: details.cause })
    this.name = 'JiraApiError'
    this.operation = details.operation
    this.status = details.status
    this.errorMessages = details.errorMessages ?? []
    this.fieldErrors = details.fieldErrors ?? {}
    this.retryAfterSeconds = details.retryAfterSeconds
    this.issueId = details.issueId
    this.body = details.body
  }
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
 * Reads Jira's error lists from a response body.
 * @param body - The parsed body.
 * @returns The `errorMessages` and per-field `errors` (empty when absent).
 */
const readJiraErrors = (
  body: unknown,
): { errorMessages: string[]; fieldErrors: Record<string, string> } => {
  const errorMessages: string[] = []
  const fieldErrors: Record<string, string> = {}
  if (isRecord(body)) {
    if (Array.isArray(body.errorMessages)) {
      for (const message of body.errorMessages) {
        if (typeof message === 'string' && message !== '') errorMessages.push(message)
      }
    }
    if (isRecord(body.errors)) {
      for (const [field, message] of Object.entries(body.errors)) {
        if (typeof message === 'string' && message !== '') fieldErrors[field] = message
      }
    }
  }
  return { errorMessages, fieldErrors }
}

/**
 * Reads the `Retry-After` header as seconds.
 * @param headers - The response headers.
 * @returns The delay in seconds, or `undefined` when absent or not a number.
 */
const retryAfterOf = (headers: Headers): number | undefined => {
  const value = headers.get('retry-after')
  if (value === null || value.trim() === '') return undefined
  const seconds = Number(value)
  return Number.isFinite(seconds) && seconds >= 0 ? seconds : undefined
}

/**
 * Whether a path segment is an ordinary name: non-empty, well-formed
 * percent-encoding, and not `.` / `..` in any encoding (the URL parser
 * resolves `%2e%2e` like `..`, which would climb out of the REST base).
 * @param segment - One segment of the path.
 * @returns `true` for an ordinary segment.
 */
const isPlainSegment = (segment: string): boolean => {
  let decoded: string
  try {
    decoded = decodeURIComponent(segment)
  } catch (_error) {
    // Intentional: malformed percent-encoding is simply not a plain segment;
    // the caller throws a TypeError naming the path.
    return false
  }
  return decoded !== '' && decoded !== '.' && decoded !== '..'
}

/**
 * Checks a request path and joins the query string.
 * @param request - The request.
 * @returns The path plus query, relative to the REST base.
 * @throws {TypeError} When the path is not a safe relative path.
 */
const pathWithQuery = (request: JiraRequest): string => {
  const { path } = request
  if (!PATH_FORMAT.test(path) || !path.split('/').slice(1).every(isPlainSegment)) {
    throw new TypeError(
      `jiraRequest: path must start with "/" and hold only non-empty URL-encoded segments ` +
        `(no "..", query or fragment) — put query parameters in \`query\`; got ` +
        JSON.stringify(path),
    )
  }
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(request.query ?? {})) {
    if (value !== undefined) params.append(key, String(value))
  }
  const query = params.toString()
  return query ? `${path}?${query}` : path
}

/**
 * Reports a failure to bond telemetry and hands the error back to be thrown.
 * Only class-stable facts are reported — never the token, a body, an issue
 * title or a provider message that may echo input.
 * @param name - The failure class (e.g. `JiraHttp429`, `JiraTimeout`).
 * @param error - The error about to be thrown.
 * @returns The same error.
 */
export const failure = (name: string, error: JiraApiError): JiraApiError => {
  trackBondFailure({
    bond: TELEMETRY_BOND,
    operation: error.operation,
    error: { name },
    ...(error.status === undefined ? {} : { detail: `http ${error.status}` }),
  })
  return error
}

/**
 * Builds (and reports) the error for a response that is not what the call
 * asked for.
 * @param operation - The provider operation.
 * @param what - What the response should have been (for the message).
 * @param body - The body that could not be read.
 * @returns The error to throw.
 */
export const invalidResponse = (operation: string, what: string, body: unknown): JiraApiError =>
  failure(
    'JiraInvalidResponse',
    new JiraApiError(`Jira ${operation} returned data that is not ${what}`, { operation, body }),
  )

/**
 * Sends one request to the Jira Cloud REST API v3.
 *
 * The environment is read INSIDE the call — never at import time — so
 * `JIRA_DOMAIN` / `JIRA_EMAIL` / `JIRA_API_TOKEN` / `JIRA_BASE_URL` resolved
 * into `process.env` after this module is imported are the values used on the
 * next call. Redirects are refused (`redirect: 'error'`) so the credentials
 * are never replayed to another host.
 *
 * @param request - The operation, method, path, query and body.
 * @returns The parsed JSON body; `undefined` for an empty body (HTTP 204);
 *   `null` for HTTP 404 when `allowNotFound` is set.
 * @throws {Error} A tagged config-missing error when a required secret is not
 *   set, or a plain `Error` when a configured value is malformed.
 * @throws {TypeError} When `path` is not a safe relative path.
 * @throws {JiraApiError} For a non-2xx response, a network failure, a timeout,
 *   or a 2xx body that is not JSON.
 */
export const jiraRequest = async (request: JiraRequest): Promise<unknown> => {
  const config = resolveJiraConfig()
  const { operation } = request
  const url = `${config.baseUrl}${pathWithQuery(request)}`
  const headers: Record<string, string> = {
    Accept: 'application/json',
    Authorization: config.authorization,
  }
  if (request.body !== undefined) headers['Content-Type'] = 'application/json'

  let response: Response
  let text: string
  try {
    response = await fetch(url, {
      method: request.method ?? 'GET',
      redirect: 'error',
      headers,
      ...(request.body === undefined ? {} : { body: JSON.stringify(request.body) }),
      signal: AbortSignal.timeout(JIRA_TIMEOUT_MS),
    })
    text = await response.text()
  } catch (error) {
    const timedOut = isRecord(error) && error.name === 'TimeoutError'
    throw failure(
      timedOut ? 'JiraTimeout' : 'JiraNetworkError',
      new JiraApiError(
        timedOut
          ? `Jira ${operation} timed out after ${JIRA_TIMEOUT_MS} ms`
          : `Jira ${operation} request failed before a response arrived`,
        { operation, cause: error },
      ),
    )
  }

  const status = response.status
  const parsed = parseJson(text)

  if (status === 404 && request.allowNotFound) return null

  if (!response.ok) {
    const { errorMessages, fieldErrors } = readJiraErrors(parsed)
    const reasons = [
      ...errorMessages,
      ...Object.entries(fieldErrors).map(([field, message]) => `${field}: ${message}`),
    ]
    const shown = reasons.length > 0 ? `: ${reasons.join('; ').slice(0, MAX_MESSAGE_LEN)}` : ''
    throw failure(
      `JiraHttp${status}`,
      new JiraApiError(`Jira API error ${status} during ${operation}${shown}`, {
        operation,
        status,
        errorMessages,
        fieldErrors,
        retryAfterSeconds: retryAfterOf(response.headers),
        body: parsed ?? (text.slice(0, MAX_BODY_EXCERPT) || undefined),
      }),
    )
  }

  if (text.trim() === '') return undefined
  if (parsed === undefined) {
    throw failure(
      'JiraInvalidResponse',
      new JiraApiError(`Jira ${operation} returned a body that is not JSON`, {
        operation,
        status,
        body: text.slice(0, MAX_BODY_EXCERPT),
      }),
    )
  }
  return parsed
}
