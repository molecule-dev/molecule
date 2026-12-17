/**
 * Errors thrown by the Weaviate vector store bond.
 *
 * Neither class carries `statusCode` / `errorKey`: a Weaviate status describes
 * OUR request to Weaviate (a 401 is a bad `WEAVIATE_API_KEY`, a 422 a class
 * definition Weaviate refused), not the caller's request to the app, so the API
 * middleware must fall through to its generic 500 rather than echo it.
 *
 * @module
 */

import type { WeaviateErrorBody } from './types.js'

/** `WeaviateApiError.code` for errors reported in a GraphQL response's `errors` array. */
export const WEAVIATE_GRAPHQL_ERROR_CODE = 'graphql_error'

/** `WeaviateApiError.code` for per-object failures inside a 2xx batch response. */
export const WEAVIATE_BATCH_ERROR_CODE = 'batch_error'

/** Longest Weaviate error detail kept in an error message. */
const MAX_DETAIL_LENGTH = 500

/**
 * Maps an HTTP status to the stable `code` carried by {@link WeaviateApiError}.
 * Weaviate's REST error bodies hold only free-text messages, so the code is
 * derived from the status.
 *
 * @param status - HTTP status of the Weaviate response.
 * @returns `bad_request`, `unauthorized`, `forbidden`, `not_found`, `conflict`,
 * `unprocessable`, `rate_limited`, `server_error`, or `http_<status>` for anything else.
 */
export function weaviateErrorCode(status: number): string {
  switch (status) {
    case 400:
      return 'bad_request'
    case 401:
      return 'unauthorized'
    case 403:
      return 'forbidden'
    case 404:
      return 'not_found'
    case 409:
      return 'conflict'
    case 422:
      return 'unprocessable'
    case 429:
      return 'rate_limited'
    default:
      return status >= 500 ? 'server_error' : `http_${status}`
  }
}

/**
 * The label that opens an error message for a given code.
 *
 * @param status - HTTP status of the response.
 * @param code - The error code.
 * @returns e.g. `Weaviate API error 401`, `Weaviate GraphQL error`, `Weaviate batch error`.
 */
function labelFor(status: number, code: string): string {
  if (code === WEAVIATE_GRAPHQL_ERROR_CODE) return 'Weaviate GraphQL error'
  if (code === WEAVIATE_BATCH_ERROR_CODE) return 'Weaviate batch error'
  return `Weaviate API error ${status}`
}

/**
 * A failed Weaviate request: a non-2xx response, a GraphQL response carrying
 * `errors`, or a batch response in which some objects failed.
 *
 * `status` is the HTTP status (200 for GraphQL and batch errors, which Weaviate
 * reports inside a successful response), `code` a stable code (see
 * `weaviateErrorCode`, plus `graphql_error` and `batch_error`), and `body` the
 * collected error messages when the response was Weaviate JSON (a proxy's 502
 * page leaves it `undefined`).
 */
export class WeaviateApiError extends Error {
  /** HTTP status of the Weaviate response. */
  readonly status: number
  /** Stable code: status-derived (`not_found`, `unauthorized`, …), `graphql_error` or `batch_error`. */
  readonly code: string
  /** The collected error messages, when the response was Weaviate JSON. */
  readonly body: WeaviateErrorBody | undefined

  /**
   * Builds the error from a failed Weaviate response.
   *
   * @param status - HTTP status of the response.
   * @param body - The collected error messages, if the response was Weaviate JSON.
   * @param rawBody - The raw response text (used in the message when there are no messages).
   * @param code - The error code; defaults to the status-derived code.
   */
  constructor(
    status: number,
    body: WeaviateErrorBody | undefined,
    rawBody: string,
    code: string = weaviateErrorCode(status),
  ) {
    const detail =
      body && body.messages.length > 0
        ? body.messages.join('; ')
        : rawBody.trim() || 'no response body'
    super(`${labelFor(status, code)}: ${detail.slice(0, MAX_DETAIL_LENGTH)}`)
    this.name = 'WeaviateApiError'
    this.status = status
    this.code = code
    this.body = body
  }
}

/**
 * Weaviate could not be reached: a refused connection, a DNS failure, a TLS
 * error, a redirect (refused so the API key is never replayed elsewhere), or no
 * response within the configured timeout. The original error is kept as
 * `cause`; the message names the origin that was dialed (never its
 * credentials) so a missing `WEAVIATE_URL` that fell back to localhost is obvious.
 */
export class WeaviateConnectionError extends Error {
  /** The origin (scheme, host, port) the request was sent to. */
  readonly origin: string
  /** Whether the request was aborted by the configured timeout. */
  readonly timedOut: boolean

  /**
   * Builds the error from a failed `fetch`.
   *
   * @param origin - The origin the request was sent to.
   * @param timedOut - Whether the configured timeout aborted the request.
   * @param timeoutMs - The configured timeout, used in the message.
   * @param cause - The error `fetch` threw.
   */
  constructor(origin: string, timedOut: boolean, timeoutMs: number, cause: unknown) {
    super(
      timedOut
        ? `Weaviate at ${origin} did not respond within ${timeoutMs} ms.`
        : `Could not reach Weaviate at ${origin} — check that Weaviate is running and WEAVIATE_URL points at it.`,
      { cause },
    )
    this.name = 'WeaviateConnectionError'
    this.origin = origin
    this.timedOut = timedOut
  }
}
