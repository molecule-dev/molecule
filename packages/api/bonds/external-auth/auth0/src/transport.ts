/**
 * Auth0 HTTP constants and the error every failed Auth0 response becomes.
 *
 * @module
 */

// Side-effect import: registers this bond's secret definitions so the runtime
// registry is populated even when this module is imported directly (not
// through the package barrel).
import './secrets.js'

import type { Auth0ErrorBody } from './types.js'

/**
 * Auth0's default base URL. Auth0 has no shared API host: every tenant is
 * served from its own domain, so `{domain}` stands for `AUTH0_DOMAIN`.
 * Override the whole URL with `AUTH0_BASE_URL`.
 */
export const AUTH0_DEFAULT_BASE_URL = 'https://{domain}'

/** How long one request to Auth0 may take before it is aborted, in milliseconds. */
export const AUTH0_REQUEST_TIMEOUT_MS = 15_000

/** How long a fetched signing-key set (JWKS) is reused before it is fetched again, in milliseconds. */
export const AUTH0_JWKS_CACHE_TTL_MS = 10 * 60 * 1000

/**
 * The shortest gap between two signing-key fetches caused by tokens whose key
 * id is not in the cache, in milliseconds. A rotated key is picked up after
 * at most this long, and a flood of tokens with made-up key ids cannot turn
 * into a flood of requests to Auth0.
 */
export const AUTH0_JWKS_REFETCH_COOLDOWN_MS = 30_000

/**
 * A response from Auth0 that this bond could not use: a non-2xx status, or a
 * 2xx body without the expected content.
 *
 * `status` is the HTTP status. `code` is Auth0's machine-readable error — the
 * Management API's `errorCode` (e.g. `inexistent_user`) or the Authentication
 * API's `error` (e.g. `access_denied`) — or `invalid_response` when a 2xx body
 * was unusable. `body` is the parsed error body. Deliberately NOT tagged with
 * `statusCode` / `errorKey`: Auth0's status describes OUR request to Auth0 (a
 * 401 is a bad client secret, a 403 a missing Management API permission), not
 * the caller's request to the app, so the API middleware must fall through to
 * its generic 500 rather than echo it.
 */
export class Auth0ApiError extends Error {
  /** HTTP status of the Auth0 response. */
  readonly status: number
  /** Auth0's error code from the body, or `invalid_response`, when known. */
  readonly code: string | undefined
  /** The parsed error body, when the response was a JSON object. */
  readonly body: Auth0ErrorBody | undefined

  /**
   * Builds the error.
   * @param details - What failed.
   * @param details.status - HTTP status of the response.
   * @param details.message - What went wrong, without the status or code.
   * @param details.code - Auth0's error code, or `invalid_response`.
   * @param details.body - The parsed error body, if the response was a JSON object.
   */
  constructor(details: { status: number; message: string; code?: string; body?: Auth0ErrorBody }) {
    super(
      `Auth0 API error ${details.status}${details.code ? ` (${details.code})` : ''}: ${details.message}`,
    )
    this.name = 'Auth0ApiError'
    this.status = details.status
    this.code = details.code
    this.body = details.body
  }
}
