/**
 * The WooCommerce failure type and its telemetry.
 *
 * @module
 */

import { trackBondFailure } from '@molecule/api-analytics'

/** The bond name reported to failure telemetry. */
const TELEMETRY_BOND = 'commerce-platform-woocommerce'

/**
 * WooCommerce gave no usable answer: a non-2xx response (other than a
 * missing record), a rate limit that outlasted the retries, a network
 * failure, a refused redirect, a timeout, or a body that is not what the
 * REST API documents.
 *
 * Deliberately NOT tagged with `statusCode` / `errorKey`: the failure
 * describes OUR request to WooCommerce, not the caller's request to the app,
 * so the API error middleware falls through to its generic 500 instead of
 * echoing WooCommerce's message to the client.
 */
export class WooCommerceApiError extends Error {
  /** The provider operation that failed (e.g. `'listOrders'`). */
  readonly operation: string
  /** HTTP status of WooCommerce's response; `undefined` when none arrived. */
  readonly status: number | undefined
  /**
   * WordPress's error `code` from the response body (e.g.
   * `'woocommerce_rest_cannot_view'`, `'woocommerce_rest_authentication_error'`,
   * `'rest_no_route'`), when the body carried one.
   */
  readonly code: string | undefined
  /** The body of a non-2xx response (parsed, or the start of a non-JSON one). */
  readonly body: unknown

  /**
   * Builds the error for a WooCommerce call that produced no usable answer.
   * @param message - What went wrong.
   * @param details - The operation plus whatever WooCommerce answered.
   * @param details.operation - The provider operation that failed.
   * @param details.status - HTTP status of the response, if one arrived.
   * @param details.code - WordPress's error code, if the body carried one.
   * @param details.body - The body of a non-2xx response.
   * @param details.cause - The underlying error (a network failure or timeout).
   */
  constructor(
    message: string,
    details: {
      operation: string
      status?: number
      code?: string
      body?: unknown
      cause?: unknown
    },
  ) {
    super(message, details.cause === undefined ? undefined : { cause: details.cause })
    this.name = 'WooCommerceApiError'
    this.operation = details.operation
    this.status = details.status
    this.code = details.code
    this.body = details.body
  }
}

/**
 * Whether a value is a JSON object (not `null`, not an array).
 * @param value - The parsed value.
 * @returns `true` for an object.
 */
export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * Reports a failure to bond telemetry and hands the error back to be thrown.
 * Only class-stable facts are reported — never the keys, a search query or
 * customer data.
 * @param name - The failure class (e.g. `WooCommerceHttp401`, `WooCommerceTimeout`).
 * @param error - The error about to be thrown.
 * @returns The same error.
 */
export const failure = (name: string, error: WooCommerceApiError): WooCommerceApiError => {
  trackBondFailure({
    bond: TELEMETRY_BOND,
    operation: error.operation,
    error: { name },
    ...(error.code ? { detail: error.code } : {}),
  })
  return error
}

/**
 * Builds (and reports) the error for a 2xx response whose body is not what
 * the API documents. The body itself is not kept: it can hold customer data.
 * @param operation - The provider operation.
 * @param what - Which part of the body was wrong (for the message).
 * @returns The error to throw.
 */
export const invalidResponse = (operation: string, what: string): WooCommerceApiError =>
  failure(
    'WooCommerceInvalidResponse',
    new WooCommerceApiError(`WooCommerce ${operation} returned an unexpected body: ${what}`, {
      operation,
    }),
  )
