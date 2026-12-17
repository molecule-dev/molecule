/**
 * Errors thrown by the AWS Secrets Manager secrets provider.
 *
 * @module
 */

import type { AwsSecretsErrorBody } from './types.js'

/**
 * A non-2xx response from the AWS Secrets Manager API.
 *
 * `status` is the HTTP status, `code` is the AWS error code without its
 * namespace (`ResourceNotFoundException`, `AccessDeniedException`,
 * `UnrecognizedClientException`, `ThrottlingException`, …) and `body` is the
 * normalized error body. The message carries only AWS's error message, scrubbed
 * of any value the request carried, never a raw non-JSON reply. Deliberately
 * NOT tagged with `statusCode` / `errorKey`: the status describes the app's
 * request TO AWS (most AWS errors are a 400), not the caller's request to the
 * app, so the API middleware falls through to its generic 500 instead of
 * echoing it.
 */
export class AwsSecretsApiError extends Error {
  /** HTTP status of the AWS response. */
  readonly status: number
  /** AWS error code without its namespace, when the response carried one. */
  readonly code: string | undefined
  /** The normalized error body, when the response carried one. */
  readonly body: AwsSecretsErrorBody | undefined

  /**
   * Builds the error from a non-2xx AWS response.
   * @param status - HTTP status of the response.
   * @param code - The AWS error code without its namespace, if known.
   * @param body - The normalized error body, if the response carried one.
   */
  constructor(status: number, code: string | undefined, body: AwsSecretsErrorBody | undefined) {
    super(
      `AWS Secrets Manager API error ${status}${code ? ` (${code})` : ''}: ${body?.message ?? 'no error details'}`,
    )
    this.name = 'AwsSecretsApiError'
    this.status = status
    this.code = code
    this.body = body
  }
}
