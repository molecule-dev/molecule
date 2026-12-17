/**
 * The error the AvaTax bond throws when AvaTax gave no usable answer.
 *
 * @module
 */

/**
 * AvaTax gave no usable answer: a non-2xx response (wrong credentials, an
 * address or order AvaTax rejects, a rate limit, an outage), a network
 * failure or timeout, or a body that is not the JSON AvaTax documents.
 *
 * `status` is the HTTP status (`undefined` when no response arrived), `code`
 * is AvaTax's error code (`error.code`, e.g. `'AuthenticationException'`,
 * `'InvalidAddress'`, `'GetTaxError'`), `detail` is AvaTax's explanation
 * (`error.message`, then the first detail's `description`), and `body` is the
 * parsed response body. A `status` of 400 with an address code
 * (`InvalidAddress`, `AddressLocationNotFound`, `InvalidPostalCode`) usually
 * means the address was wrong — ask the customer to check it.
 *
 * Deliberately NOT tagged with `statusCode` / `errorKey`: the failure
 * describes OUR request to AvaTax, not the caller's request to the app, so the
 * API middleware must fall through to its generic 500 rather than echo, say,
 * AvaTax's 401 for wrong credentials.
 */
export class AvalaraApiError extends Error {
  /** HTTP status of the AvaTax response; `undefined` when none arrived. */
  readonly status: number | undefined
  /** AvaTax's error code from the body (`error.code`), when present. */
  readonly code: string | undefined
  /** AvaTax's explanation from the body, when present. */
  readonly detail: string | undefined
  /** The parsed response body (or the start of a non-JSON one), when a response arrived. */
  readonly body: unknown

  /**
   * Builds the error for an AvaTax request that produced no usable answer.
   * @param message - What went wrong.
   * @param details - The response status, error fields, body, and underlying cause.
   * @param details.status - HTTP status of the response, if one arrived.
   * @param details.code - AvaTax's error code, if the body carried one.
   * @param details.detail - AvaTax's explanation, if the body carried one.
   * @param details.body - The parsed response body, if one arrived.
   * @param details.cause - The underlying error (a network failure or timeout).
   */
  constructor(
    message: string,
    details: {
      status?: number
      code?: string
      detail?: string
      body?: unknown
      cause?: unknown
    } = {},
  ) {
    super(message, details.cause === undefined ? undefined : { cause: details.cause })
    this.name = 'AvalaraApiError'
    this.status = details.status
    this.code = details.code
    this.detail = details.detail
    this.body = details.body
  }
}
