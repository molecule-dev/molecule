/**
 * The error a failed client-to-server POST is reported as.
 *
 * @module
 */

import type { SseRequestFailure, SseRequestOperation } from './types.js'
import { isRecord } from './utilities.js'

/** Longest slice of a non-JSON response body quoted in an error message. */
const MAX_DETAIL_LENGTH = 200

/**
 * Parses a response body as JSON, tolerating an empty or non-JSON body.
 *
 * @param text - The raw response text.
 * @returns The parsed value, the raw text when it is not JSON, or `undefined` when empty.
 */
function parseBody(text: string): unknown {
  if (text === '') return undefined
  try {
    return JSON.parse(text)
  } catch (_error) {
    // Intentional: a non-JSON body (a proxy's HTML error page, plain text) is
    // kept as the raw text, which the message quotes.
    return text
  }
}

/**
 * Describes what `fetch` threw.
 *
 * @param cause - The thrown value.
 * @returns Its message.
 */
function causeMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause)
}

/**
 * A next step for the statuses whose cause is not obvious from the server's
 * own error text.
 *
 * @param operation - The failed request's kind.
 * @param status - The HTTP status.
 * @returns A sentence to append to the message, or `''`.
 */
function hintFor(operation: SseRequestOperation, status: number): string {
  if (status === 404) {
    return (
      ' The server has no stream with this client id for these credentials: the stream may have just dropped, ' +
      'the POST may have reached a different server instance than the stream, or it did not carry the cookie ' +
      'or token the stream was opened with.'
    )
  }
  if (status === 403 && operation === 'send') {
    return ' sendTo() only reaches a room after joinRoom() for it has resolved.'
  }
  return ''
}

/**
 * A client-to-server POST (`joinRoom()`, `leaveRoom()`, `send()`,
 * `sendTo()`) that failed: the server answered with a non-2xx status, or the
 * request never completed (network failure, timeout).
 *
 * `status` is the HTTP status (`undefined` when the request never completed),
 * `code` is the server's `error` string from the JSON body when it sent one
 * (e.g. `'Unknown clientId'`), and `body` is the parsed response body. The
 * original `fetch` error, if any, is on `cause`. The message never contains
 * the handshake query params.
 */
export class SseRequestError extends Error {
  /** Which request failed: a room join, a room leave, or an app event. */
  readonly operation: SseRequestOperation
  /** HTTP status of the response, or `undefined` when the request never completed. */
  readonly status: number | undefined
  /** The server's `error` string from the response body, when present. */
  readonly code: string | undefined
  /** The parsed response body (raw text when it was not JSON), when the server answered. */
  readonly body: unknown

  /**
   * Builds the error for one failed POST.
   *
   * @param operation - Which request failed.
   * @param subject - The call being carried, as the app wrote it (e.g. `sendTo("room", "event")`).
   * @param endpoint - The POST URL, without a query string.
   * @param failure - The response status and body, or what `fetch` threw.
   */
  constructor(
    operation: SseRequestOperation,
    subject: string,
    endpoint: string,
    failure: SseRequestFailure,
  ) {
    const body = failure.rawBody === undefined ? undefined : parseBody(failure.rawBody)
    const code = isRecord(body) && typeof body.error === 'string' ? body.error : undefined
    const prefix = `@molecule/app-realtime-sse: ${subject} failed: POST ${endpoint}`
    let message: string
    if (failure.status === undefined) {
      message =
        failure.timedOutAfter === undefined
          ? `${prefix} did not complete (${causeMessage(failure.cause)}).`
          : `${prefix} timed out after ${failure.timedOutAfter} ms.`
    } else {
      const text = failure.rawBody?.trim().slice(0, MAX_DETAIL_LENGTH)
      const detail = code ?? (text || 'no response body')
      message = `${prefix} responded ${failure.status} (${detail}).${hintFor(operation, failure.status)}`
    }
    super(message, failure.cause === undefined ? undefined : { cause: failure.cause })
    this.name = 'SseRequestError'
    this.operation = operation
    this.status = failure.status
    this.code = code
    this.body = body
  }
}
