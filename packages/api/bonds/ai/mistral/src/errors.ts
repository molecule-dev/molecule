/**
 * The error a rejected Mistral request is reported as.
 *
 * @module
 */

import type { MistralErrorBody } from './types.js'

/**
 * A non-2xx response from the Mistral API.
 *
 * `status` is the HTTP status, `code` is Mistral's error code (or, when the
 * body carried none, its error `type`, e.g. `invalid_request_error`), and
 * `body` is the parsed error body. Deliberately NOT tagged with `statusCode` /
 * `errorKey`: Mistral's status describes OUR request to Mistral (a 401 is a
 * bad key, a 422 a field Mistral does not accept), not the caller's request
 * to the app, so the API middleware must fall through to its generic 500
 * rather than echo it.
 *
 * `listModels()` throws it. `chat()` does not: it reports the same rejection
 * as an `{ type: 'error' }` event, as every `@molecule/api-ai` provider does.
 */
export class MistralApiError extends Error {
  /** HTTP status of the Mistral response. */
  readonly status: number
  /** Mistral's error code, or its error type when the body carried no code. */
  readonly code: string | undefined
  /** The parsed error body, when the response carried a readable one. */
  readonly body: MistralErrorBody | undefined

  /**
   * Builds the error from a non-2xx Mistral response.
   *
   * @param status - HTTP status of the response.
   * @param body - The parsed error body, if the response carried a readable one.
   * @param rawBody - The raw response text (used in the message when the body was not readable).
   */
  constructor(status: number, body: MistralErrorBody | undefined, rawBody: string) {
    const code = body?.code ?? body?.type
    const detail = body?.message ?? (rawBody.trim().slice(0, 500) || 'no response body')
    super(`Mistral API error ${status}${code ? ` (${code})` : ''}: ${detail}`)
    this.name = 'MistralApiError'
    this.status = status
    this.code = code
    this.body = body
  }
}
