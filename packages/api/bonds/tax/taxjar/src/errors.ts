/**
 * The error the TaxJar bond throws when TaxJar gave no usable answer.
 *
 * @module
 */

/**
 * TaxJar gave no usable answer: a non-2xx response (an invalid token, an
 * address TaxJar rejects, a rate limit, an outage), a network failure or
 * timeout, or a body that is not the JSON TaxJar documents.
 *
 * `status` is the HTTP status (`undefined` when no response arrived), `title`
 * and `detail` are TaxJar's error fields when the body carried them (e.g.
 * `'Bad Request'` / `'to_zip 99999 is not used within to_state CA'`), and
 * `body` is the parsed response body. A `status` of 400, 404 or 422 usually
 * means the address or order was wrong — ask the customer to check it.
 * Deliberately NOT tagged with `statusCode` / `errorKey`: the failure
 * describes OUR request to TaxJar, not the caller's request to the app, so
 * the API middleware must fall through to its generic 500 rather than echo,
 * say, TaxJar's 401 for a bad token.
 */
export class TaxJarApiError extends Error {
  /** HTTP status of the TaxJar response; `undefined` when none arrived. */
  readonly status: number | undefined
  /** TaxJar's error title from the body (`error`), when present. */
  readonly title: string | undefined
  /** TaxJar's error detail from the body (`detail`), when present. */
  readonly detail: string | undefined
  /** The parsed response body (or the start of a non-JSON one), when a response arrived. */
  readonly body: unknown

  /**
   * Builds the error for a TaxJar request that produced no usable answer.
   * @param message - What went wrong.
   * @param details - The response status, error fields, body, and underlying cause.
   * @param details.status - HTTP status of the response, if one arrived.
   * @param details.title - TaxJar's error title, if the body carried one.
   * @param details.detail - TaxJar's error detail, if the body carried one.
   * @param details.body - The parsed response body, if one arrived.
   * @param details.cause - The underlying error (a network failure or timeout).
   */
  constructor(
    message: string,
    details: {
      status?: number
      title?: string
      detail?: string
      body?: unknown
      cause?: unknown
    } = {},
  ) {
    super(message, details.cause === undefined ? undefined : { cause: details.cause })
    this.name = 'TaxJarApiError'
    this.status = details.status
    this.title = details.title
    this.detail = details.detail
    this.body = details.body
  }
}
