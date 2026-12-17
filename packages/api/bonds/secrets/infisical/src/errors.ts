/**
 * Errors thrown by the Infisical secrets provider.
 *
 * @module
 */

import type { InfisicalErrorBody } from './types.js'

/**
 * A non-2xx response from the Infisical API.
 *
 * `status` is the HTTP status, `code` is Infisical's error name from the body
 * (`NotFound`, `Unauthorized`, `PermissionDenied`, `ValidationFailure`, …) and
 * `body` is the parsed JSON error body. The message carries only the parsed
 * JSON reason, never a raw non-JSON reply. Deliberately NOT tagged with
 * `statusCode` / `errorKey`: the status describes the app's request TO
 * Infisical (a 401 is a bad credential, a 404 a wrong project, environment or
 * path), not the caller's request to the app, so the API middleware falls
 * through to its generic 500 instead of echoing it.
 */
export class InfisicalApiError extends Error {
  /** HTTP status of the Infisical response. */
  readonly status: number
  /** Infisical's error name from the body, when present. */
  readonly code: string | undefined
  /** The parsed JSON error body, when the response carried one. */
  readonly body: InfisicalErrorBody | undefined

  /**
   * Builds the error from a non-2xx Infisical response.
   * @param status - HTTP status of the response.
   * @param body - The parsed JSON error body, if the response carried one.
   */
  constructor(status: number, body: InfisicalErrorBody | undefined) {
    const code = body?.error
    super(
      `Infisical API error ${status}${code ? ` (${code})` : ''}: ${body?.message ?? 'no error details'}`,
    )
    this.name = 'InfisicalApiError'
    this.status = status
    this.code = code
    this.body = body
  }
}
