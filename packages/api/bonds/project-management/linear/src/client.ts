/**
 * Linear GraphQL client — a thin `fetch` wrapper around Linear's single
 * GraphQL endpoint. Every value travels in `variables`; documents are static.
 *
 * @module
 */

// Side-effect import: registers this bond's secret definitions so the
// runtime registry is populated even when client.js is imported directly
// (not through the package barrel).
import './secrets.js'

import { trackBondFailure } from '@molecule/api-analytics'
import { configNotConfiguredError } from '@molecule/api-secrets'

/** Linear's GraphQL endpoint. Override the full URL with `LINEAR_BASE_URL`. */
export const LINEAR_DEFAULT_BASE_URL = 'https://api.linear.app/graphql'

/** How long one Linear API call may take before it is aborted, in milliseconds. */
export const LINEAR_TIMEOUT_MS = 15_000

/** The bond name reported to failure telemetry. */
const TELEMETRY_BOND = 'project-management-linear'

/** The longest provider message copied into an error message. */
const MAX_MESSAGE_LEN = 300

/** One entry of a GraphQL `errors` array, reduced to the fields Linear documents. */
export interface LinearGraphQLErrorInfo {
  /** The raw GraphQL error message (e.g. `'Entity not found: Issue'`). */
  message: string
  /** Linear's machine-readable code (`extensions.code`, e.g. `'RATELIMITED'`, `'INPUT_ERROR'`). */
  code?: string
  /** Linear's error type (`extensions.type`, e.g. `'ratelimited'`, `'invalid input'`). */
  type?: string
  /** Linear's human-readable message (`extensions.userPresentableMessage`), when present. */
  userPresentableMessage?: string
  /** The path of the field that failed (e.g. `['issueCreate']`), when present. */
  path?: (string | number)[]
}

/**
 * Linear gave no usable answer: a GraphQL `errors` array (even on HTTP 200),
 * a non-2xx response, a network failure or timeout, a mutation that reported
 * `success: false`, or a body that is not what the query asked for.
 *
 * `code` / `type` come from the first GraphQL error's `extensions` (e.g.
 * `RATELIMITED` / `ratelimited`, `AUTHENTICATION_ERROR`, `INPUT_ERROR`,
 * `GRAPHQL_VALIDATION_FAILED`), and `errors` lists every GraphQL error.
 * Deliberately NOT tagged with `statusCode` / `errorKey` (Linear's own
 * `extensions.statusCode` is never copied): the failure describes OUR request
 * to Linear, not the caller's request to the app, so the API middleware must
 * fall through to its generic 500 rather than echo it.
 */
export class LinearApiError extends Error {
  /** HTTP status of the Linear response; `undefined` when none arrived. */
  readonly status: number | undefined
  /** The first GraphQL error's `extensions.code`, when present. */
  readonly code: string | undefined
  /** The first GraphQL error's `extensions.type`, when present. */
  readonly type: string | undefined
  /** Every GraphQL error Linear returned (empty when the failure was not a GraphQL error). */
  readonly errors: readonly LinearGraphQLErrorInfo[]
  /** Seconds Linear asked us to wait (`Retry-After`), when it sent one. */
  readonly retryAfterSeconds: number | undefined
  /** The provider operation that failed (e.g. `'createIssue'`). */
  readonly operation: string
  /** The parsed response body (or the start of a non-JSON one), when a response arrived. */
  readonly body: unknown

  /**
   * Builds the error for a Linear call that produced no usable answer.
   * @param message - What went wrong.
   * @param details - The operation plus whatever the response carried.
   * @param details.operation - The provider operation that failed.
   * @param details.status - HTTP status of the response, if one arrived.
   * @param details.errors - The GraphQL errors, if the body carried any.
   * @param details.retryAfterSeconds - The `Retry-After` delay, if Linear sent one.
   * @param details.body - The parsed response body, if one arrived.
   * @param details.cause - The underlying error (a network failure or timeout).
   */
  constructor(
    message: string,
    details: {
      operation: string
      status?: number
      errors?: readonly LinearGraphQLErrorInfo[]
      retryAfterSeconds?: number
      body?: unknown
      cause?: unknown
    },
  ) {
    super(message, details.cause === undefined ? undefined : { cause: details.cause })
    this.name = 'LinearApiError'
    this.operation = details.operation
    this.status = details.status
    this.errors = details.errors ?? []
    this.code = this.errors[0]?.code
    this.type = this.errors[0]?.type
    this.retryAfterSeconds = details.retryAfterSeconds
    this.body = details.body
  }
}

/** One Linear GraphQL call. */
export interface LinearRequest {
  /** The provider operation making the call, for errors and telemetry. */
  operation: string
  /**
   * A STATIC GraphQL document. Never build it from input: every value goes
   * in `variables` (declared as `$name` in the document).
   */
  query: string
  /** The GraphQL variables; `undefined` values are left out. */
  variables?: Record<string, unknown>
  /**
   * Resolve `null` instead of throwing when every GraphQL error says the
   * entity was not found (used by getters and idempotent deletes).
   */
  allowNotFound?: boolean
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
 * Reads a non-empty string property.
 * @param record - The object.
 * @param key - The property to read.
 * @returns The string, or `undefined` when absent, empty or not a string.
 */
const stringOf = (record: Record<string, unknown>, key: string): string | undefined => {
  const value = record[key]
  return typeof value === 'string' && value !== '' ? value : undefined
}

/**
 * Reduces a GraphQL `errors` array to the documented fields. Linear's
 * `extensions.statusCode` / `extensions.http` are deliberately dropped.
 * @param errors - The raw `errors` array.
 * @returns One entry per error.
 */
const readGraphQLErrors = (errors: unknown[]): LinearGraphQLErrorInfo[] =>
  errors.map((raw) => {
    if (!isRecord(raw)) return { message: 'Unknown GraphQL error' }
    const extensions = isRecord(raw.extensions) ? raw.extensions : {}
    const info: LinearGraphQLErrorInfo = {
      message: stringOf(raw, 'message') ?? 'Unknown GraphQL error',
    }
    const code = stringOf(extensions, 'code')
    const type = stringOf(extensions, 'type')
    const userPresentableMessage = stringOf(extensions, 'userPresentableMessage')
    if (code) info.code = code
    if (type) info.type = type
    if (userPresentableMessage) info.userPresentableMessage = userPresentableMessage
    if (
      Array.isArray(raw.path) &&
      raw.path.every((part) => typeof part === 'string' || typeof part === 'number')
    ) {
      info.path = raw.path as (string | number)[]
    }
    return info
  })

/**
 * Whether a GraphQL error says the referenced entity does not exist (or the
 * key cannot see it — Linear answers both the same way).
 * @param error - One GraphQL error.
 * @returns `true` for a not-found error.
 */
export const isNotFoundError = (error: LinearGraphQLErrorInfo): boolean =>
  error.code === 'ENTITY_NOT_FOUND' ||
  /^entity not found\b/i.test(error.message) ||
  /^could not find referenced\b/i.test(error.userPresentableMessage ?? '')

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
 * Builds the `Authorization` header value from `LINEAR_API_KEY`. A personal
 * API key (`lin_api_…`) is sent as-is, as Linear requires; an OAuth access
 * token is sent as `Bearer <token>` — either given with the `Bearer ` prefix
 * or recognized by Linear's `lin_oauth_` prefix.
 * @param key - The configured key or token.
 * @returns The header value.
 * @throws {Error} When the key is not a single token (it contains whitespace).
 */
export const linearAuthorization = (key: string): string => {
  const trimmed = key.trim()
  const bearer = /^bearer(?:\s+|$)/i.exec(trimmed)
  const token = bearer ? trimmed.slice(bearer[0].length) : trimmed
  if (token === '' || /\s/.test(token)) {
    throw new Error(
      'LINEAR_API_KEY must be a single token: a personal API key (lin_api_…), an OAuth ' +
        'access token (lin_oauth_…), or "Bearer <token>" — it contains whitespace or is empty.',
    )
  }
  return bearer || token.startsWith('lin_oauth_') ? `Bearer ${token}` : token
}

/**
 * Resolves the GraphQL endpoint from the environment on each call (late
 * secrets resolution is honored), trimming any trailing slash. Refuses a
 * plain-http endpoint off localhost so the API key never crosses the network
 * in the clear.
 * @returns The endpoint URL.
 * @throws {Error} When `LINEAR_BASE_URL` is not an absolute https URL (http only on localhost).
 */
const resolveEndpoint = (): string => {
  const configured = process.env.LINEAR_BASE_URL?.trim()
  if (!configured) return LINEAR_DEFAULT_BASE_URL
  let url: URL
  try {
    url = new URL(configured)
  } catch (error) {
    throw new Error(
      `LINEAR_BASE_URL must be the full GraphQL endpoint URL (e.g. ${LINEAR_DEFAULT_BASE_URL}).`,
      { cause: error },
    )
  }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) {
    throw new Error(
      'LINEAR_BASE_URL must use https (plain http is allowed only on localhost), so the ' +
        'API key is never sent unencrypted.',
    )
  }
  return configured.replace(/\/+$/, '')
}

/**
 * Reports a failure to bond telemetry and hands the error back to be thrown.
 * Only class-stable facts are reported — never the key, a variable, an issue
 * title or a provider message that may echo input.
 * @param name - The failure class (e.g. `LinearGraphQL_RATELIMITED`, `LinearTimeout`).
 * @param error - The error about to be thrown.
 * @returns The same error.
 */
export const failure = (name: string, error: LinearApiError): LinearApiError => {
  trackBondFailure({
    bond: TELEMETRY_BOND,
    operation: error.operation,
    error: { name },
    ...(error.status === undefined ? {} : { detail: `http ${error.status}` }),
  })
  return error
}

/**
 * Builds (and reports) the error for a response whose `data` is not what the
 * query asked for.
 * @param operation - The provider operation.
 * @param what - What the data should have been (for the message).
 * @param data - The data that could not be read.
 * @returns The error to throw.
 */
export const invalidResponse = (operation: string, what: string, data: unknown): LinearApiError =>
  failure(
    'LinearInvalidResponse',
    new LinearApiError(`Linear ${operation} returned data that is not ${what}`, {
      operation,
      body: data,
    }),
  )

/**
 * Builds (and reports) the error for a mutation that answered `success: false`.
 * @param operation - The provider operation.
 * @param data - The mutation payload.
 * @returns The error to throw.
 */
export const unsuccessful = (operation: string, data: unknown): LinearApiError =>
  failure(
    'LinearMutationUnsuccessful',
    new LinearApiError(`Linear ${operation} reported success: false`, { operation, body: data }),
  )

/**
 * Sends one GraphQL request to Linear.
 *
 * The environment is read INSIDE the call — never at import time — so a
 * `LINEAR_API_KEY` / `LINEAR_BASE_URL` resolved into `process.env` after this
 * module is imported is the value used on the next call. Redirects are
 * refused (`redirect: 'error'`) so the key is never replayed to another host.
 * A GraphQL `errors` array fails the call whatever the HTTP status (Linear
 * answers many failures with HTTP 200), even when partial `data` came back.
 *
 * @param request - The operation, static document and variables.
 * @returns The response's `data` object, or `null` when `allowNotFound` is set
 *   and every GraphQL error is a not-found error.
 * @throws {Error} A tagged config-missing error when `LINEAR_API_KEY` is not set,
 *   or a plain `Error` when `LINEAR_API_KEY` / `LINEAR_BASE_URL` is malformed.
 * @throws {LinearApiError} For GraphQL errors, a non-2xx response, a network
 *   failure, a timeout, or a body without a `data` object.
 */
export async function linearRequest(
  request: LinearRequest & { allowNotFound: true },
): Promise<Record<string, unknown> | null>
/**
 * Sends one GraphQL request to Linear; see the implementation's documentation.
 * @param request - The operation, static document and variables.
 * @returns The response's `data` object.
 * @throws {LinearApiError} When Linear gives no usable answer.
 */
export async function linearRequest(
  request: LinearRequest & { allowNotFound?: false },
): Promise<Record<string, unknown>>
/**
 * Sends one GraphQL request to Linear; see the first overload's documentation.
 * @param request - The operation, static document and variables.
 * @returns The response's `data` object, or `null` for an allowed not-found.
 * @throws {LinearApiError} When Linear gives no usable answer.
 */
export async function linearRequest(
  request: LinearRequest,
): Promise<Record<string, unknown> | null> {
  const key = process.env.LINEAR_API_KEY
  if (!key || !key.trim()) {
    // Tagged config-missing error → clean 503 + 'config.notConfigured'
    // instead of every call failing with Linear's 401.
    throw configNotConfiguredError('LINEAR_API_KEY', 'Project management')
  }
  const authorization = linearAuthorization(key)
  const endpoint = resolveEndpoint()
  const { operation } = request

  let response: Response
  let text: string
  try {
    response = await fetch(endpoint, {
      method: 'POST',
      redirect: 'error',
      headers: {
        Accept: 'application/json',
        Authorization: authorization,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ query: request.query, variables: request.variables ?? {} }),
      signal: AbortSignal.timeout(LINEAR_TIMEOUT_MS),
    })
    text = await response.text()
  } catch (error) {
    const timedOut = isRecord(error) && error.name === 'TimeoutError'
    throw failure(
      timedOut ? 'LinearTimeout' : 'LinearNetworkError',
      new LinearApiError(
        timedOut
          ? `Linear ${operation} timed out after ${LINEAR_TIMEOUT_MS} ms`
          : `Linear ${operation} request failed before a response arrived`,
        { operation, cause: error },
      ),
    )
  }

  const parsed = parseJson(text)
  const status = response.status
  const retryAfterSeconds = retryAfterOf(response.headers)

  if (isRecord(parsed) && parsed.errors !== undefined) {
    if (!Array.isArray(parsed.errors) || parsed.errors.length === 0) {
      throw failure(
        'LinearInvalidResponse',
        new LinearApiError(`Linear ${operation} returned a malformed errors field`, {
          operation,
          status,
          body: parsed,
        }),
      )
    }
    const errors = readGraphQLErrors(parsed.errors)
    if (request.allowNotFound && errors.every(isNotFoundError)) return null
    const first = errors[0] as LinearGraphQLErrorInfo
    const shown = (first.userPresentableMessage ?? first.message).slice(0, MAX_MESSAGE_LEN)
    const more = errors.length > 1 ? ` (+${errors.length - 1} more)` : ''
    throw failure(
      `LinearGraphQL_${first.code ?? 'UNKNOWN'}`,
      new LinearApiError(
        `Linear API error${first.code ? ` ${first.code}` : ''} during ${operation}: ${shown}${more}`,
        { operation, status, errors, retryAfterSeconds, body: parsed },
      ),
    )
  }

  if (!response.ok) {
    throw failure(
      `LinearHttp${status}`,
      new LinearApiError(`Linear API error ${status} during ${operation}`, {
        operation,
        status,
        retryAfterSeconds,
        body: parsed ?? (text.slice(0, 500) || undefined),
      }),
    )
  }

  if (!isRecord(parsed) || !isRecord(parsed.data)) {
    throw failure(
      'LinearInvalidResponse',
      new LinearApiError(`Linear ${operation} returned a body without a data object`, {
        operation,
        status,
        body: parsed ?? (text.slice(0, 500) || undefined),
      }),
    )
  }
  return parsed.data
}
