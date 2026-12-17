/**
 * Errors thrown by the Qdrant vector store bond.
 *
 * Neither class carries `statusCode` / `errorKey`: a Qdrant status describes OUR
 * request to Qdrant (a 401 is a bad `QDRANT_API_KEY`, a 404 a collection that
 * was never created), not the caller's request to the app, so the API
 * middleware must fall through to its generic 500 rather than echo it.
 *
 * @module
 */

import type { QdrantErrorBody } from './types.js'

/**
 * Maps an HTTP status to the stable `code` carried by {@link QdrantApiError}.
 * Qdrant's error bodies hold only a free-text message, so the code is derived
 * from the status.
 *
 * @param status - HTTP status of the Qdrant response.
 * @returns `not_found`, `bad_request`, `unauthorized`, `forbidden`, `conflict`,
 * `rate_limited`, `server_error`, or `http_<status>` for anything else.
 */
export function qdrantErrorCode(status: number): string {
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
    case 429:
      return 'rate_limited'
    default:
      return status >= 500 ? 'server_error' : `http_${status}`
  }
}

/**
 * A non-2xx response from the Qdrant REST API.
 *
 * `status` is the HTTP status, `code` a stable status-derived code (see
 * `qdrantErrorCode`), and `body` the parsed `{ error, time }` body when the
 * response was Qdrant JSON (a proxy's 502 page or a plain-text auth refusal
 * leaves it `undefined`).
 */
export class QdrantApiError extends Error {
  /** HTTP status of the Qdrant response. */
  readonly status: number
  /** Stable status-derived code (`not_found`, `bad_request`, `unauthorized`, …). */
  readonly code: string
  /** The parsed error body, when the response was Qdrant JSON. */
  readonly body: QdrantErrorBody | undefined

  /**
   * Builds the error from a non-2xx Qdrant response.
   *
   * @param status - HTTP status of the response.
   * @param body - The parsed error body, if the response was Qdrant JSON.
   * @param rawBody - The raw response text (used in the message when the body was not JSON).
   */
  constructor(status: number, body: QdrantErrorBody | undefined, rawBody: string) {
    const detail = body?.error ?? (rawBody.trim().slice(0, 300) || 'no response body')
    super(`Qdrant API error ${status}: ${detail}`)
    this.name = 'QdrantApiError'
    this.status = status
    this.code = qdrantErrorCode(status)
    this.body = body
  }
}

/**
 * Qdrant could not be reached: a refused connection, a DNS failure, a TLS
 * error, or no response within the configured timeout. The original error is
 * kept as `cause`; the message names the origin that was dialed (never its
 * credentials) so a missing `QDRANT_URL` that fell back to localhost is obvious.
 */
export class QdrantConnectionError extends Error {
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
        ? `Qdrant at ${origin} did not respond within ${timeoutMs} ms.`
        : `Could not reach Qdrant at ${origin} — check that Qdrant is running and QDRANT_URL points at it.`,
      { cause },
    )
    this.name = 'QdrantConnectionError'
    this.origin = origin
    this.timedOut = timedOut
  }
}
