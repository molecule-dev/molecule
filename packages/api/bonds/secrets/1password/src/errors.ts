/**
 * Errors thrown by the 1Password Connect secrets provider.
 *
 * None of them carries a secret value or the Connect token: messages are
 * built from status codes, Connect's own diagnostic text (with the token and
 * any value being written replaced by `[redacted]`), secret KEY names and
 * the configured vault reference.
 *
 * @module
 */

import type { OnePasswordErrorBody } from './types.js'

/** Longest slice of a non-JSON error body kept in an error message. */
const MAX_RAW_DETAIL_LENGTH = 200

/**
 * Maps a Connect HTTP status to a stable, machine-readable error code.
 * @param status - HTTP status of the Connect response.
 * @returns The code (`invalid_token`, `forbidden`, `not_found`, …).
 */
const codeForStatus = (status: number): string => {
  switch (status) {
    case 400:
      return 'bad_request'
    case 401:
      return 'invalid_token'
    case 403:
      return 'forbidden'
    case 404:
      return 'not_found'
    case 409:
      return 'conflict'
    case 413:
      return 'payload_too_large'
    case 429:
      return 'rate_limited'
    default:
      return status >= 500 ? 'server_error' : `http_${status}`
  }
}

/**
 * A non-2xx response from the 1Password Connect API.
 *
 * `status` is the HTTP status, `code` a stable classification of it
 * (`bad_request`, `invalid_token`, `forbidden`, `not_found`, `conflict`,
 * `payload_too_large`, `rate_limited`, `server_error`, or `http_<status>`),
 * and `body` Connect's parsed `{ status, message }` error body. Deliberately
 * NOT tagged with `statusCode` / `errorKey`: Connect's status describes OUR
 * request to the vault (a 401 is a bad token, a 404 a missing vault or item),
 * not the caller's request to the app, so the API middleware must fall
 * through to its generic 500 rather than echo it.
 */
export class OnePasswordApiError extends Error {
  /** HTTP status of the Connect response. */
  readonly status: number
  /** Stable classification of `status`. */
  readonly code: string
  /** The parsed (redacted) error body, when the response was JSON. */
  readonly body: OnePasswordErrorBody | undefined

  /**
   * Builds the error from a non-2xx Connect response.
   * @param status - HTTP status of the response.
   * @param body - The parsed, redacted error body, if the response was JSON.
   * @param rawBody - The redacted raw response text (quoted when the body was not JSON).
   */
  constructor(status: number, body: OnePasswordErrorBody | undefined, rawBody: string) {
    const raw = rawBody.trim()
    const detail = body?.message ?? (raw ? raw.slice(0, MAX_RAW_DETAIL_LENGTH) : 'no response body')
    super(`1Password Connect API error ${status}: ${detail}`)
    this.name = 'OnePasswordApiError'
    this.status = status
    this.code = codeForStatus(status)
    this.body = body
  }
}

/**
 * The request never produced a Connect response: connection refused, DNS
 * failure, TLS error, a redirect (refused on purpose so the token is never
 * forwarded), or the 10 s timeout. The underlying error is NOT attached —
 * `fetch` can quote a malformed `Authorization` header in its message.
 */
export class OnePasswordNetworkError extends Error {
  /** A credential-free reason such as `ECONNREFUSED` or `TimeoutError`, when known. */
  readonly reason: string | undefined

  /**
   * Builds the error from a credential-free failure reason.
   * @param reason - A system error code or error name, when one was available.
   */
  constructor(reason: string | undefined) {
    super(`1Password Connect request failed${reason ? ` (${reason})` : ''}.`)
    this.name = 'OnePasswordNetworkError'
    this.reason = reason
  }
}

/**
 * Connect answered 2xx with a body that does not match its documented shape
 * (for example a proxy's HTML page, or a vault list that is not an array).
 * The body itself is never quoted — it may hold secret values.
 */
export class OnePasswordResponseError extends Error {
  /**
   * Builds the error for an unusable success response.
   * @param what - What the response should have contained (e.g. `'item list'`).
   */
  constructor(what: string) {
    super(`1Password Connect returned an invalid ${what}.`)
    this.name = 'OnePasswordResponseError'
  }
}

/**
 * A connection setting is present but unusable — for example
 * `OP_CONNECT_HOST` is not an http(s) URL, or `OP_CONNECT_TOKEN` contains
 * spaces or line breaks. The message names the setting, never its value.
 */
export class OnePasswordConfigError extends Error {
  /** The environment variable the setting comes from (e.g. `'OP_CONNECT_HOST'`). */
  readonly key: string

  /**
   * Builds the configuration error.
   * @param key - The environment variable name of the unusable setting.
   * @param problem - What is wrong and how to fix it (never the value itself).
   */
  constructor(key: string, problem: string) {
    super(`${key} ${problem}`)
    this.name = 'OnePasswordConfigError'
    this.key = key
  }
}

/**
 * The vault or item cannot be identified unambiguously: `OP_CONNECT_VAULT`
 * matches no vault the token can see, several vaults share its title, several
 * items share a secret's title, or an item has no single field to use as the
 * secret's value.
 */
export class OnePasswordLookupError extends Error {
  /**
   * Builds the lookup error.
   * @param message - What could not be resolved and how to fix it (no secret values).
   */
  constructor(message: string) {
    super(message)
    this.name = 'OnePasswordLookupError'
  }
}
