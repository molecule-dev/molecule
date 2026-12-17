/**
 * The Shopify failure type and its telemetry.
 *
 * @module
 */

import { trackBondFailure } from '@molecule/api-analytics'

/** The bond name reported to failure telemetry. */
const TELEMETRY_BOND = 'commerce-platform-shopify'

/** One entry of a GraphQL response's top-level `errors` array. */
export interface ShopifyGraphqlErrorDetail {
  /** Shopify's message. */
  message: string
  /** Shopify's `extensions.code` (e.g. `'ACCESS_DENIED'`, `'THROTTLED'`), when present. */
  code?: string
  /** The response path the error belongs to, when present. */
  path?: (string | number)[]
}

/** One entry of a mutation payload's `userErrors` array. */
export interface ShopifyUserErrorDetail {
  /** Shopify's message. */
  message: string
  /** The input field path the error refers to, when present. */
  field?: string[]
  /** Shopify's error code, when present. */
  code?: string
}

/**
 * Shopify gave no usable answer: a non-2xx response, a GraphQL `errors` or
 * `userErrors` entry, a rate limit that outlasted the retries, a network
 * failure or timeout, or a body that is not what the API documents.
 *
 * Deliberately NOT tagged with `statusCode` / `errorKey`: the failure
 * describes OUR request to Shopify, not the caller's request to the app, so
 * the API error middleware falls through to its generic 500 instead of
 * echoing Shopify's message to the client.
 */
export class ShopifyApiError extends Error {
  /** The provider operation that failed (e.g. `'listOrders'`). */
  readonly operation: string
  /** HTTP status of Shopify's response; `undefined` when none arrived. */
  readonly status: number | undefined
  /**
   * The failure's code: the first GraphQL error's `extensions.code` (e.g.
   * `'ACCESS_DENIED'`, `'MAX_COST_EXCEEDED'`), `'THROTTLED'` for a rate
   * limit, `'USER_ERRORS'` for `userErrors`, or the OAuth `error` of a failed
   * token request (e.g. `'shop_not_permitted'`).
   */
  readonly code: string | undefined
  /** Shopify's `X-Request-Id` for the failed call — what Shopify support asks for. */
  readonly requestId: string | undefined
  /** Every GraphQL `errors` entry (empty when the failure was not a GraphQL error). */
  readonly errors: ShopifyGraphqlErrorDetail[]
  /** Every `userErrors` entry (empty when the failure was not a user error). */
  readonly userErrors: ShopifyUserErrorDetail[]
  /** The body of a non-2xx response (parsed, or the start of a non-JSON one). */
  readonly body: unknown

  /**
   * Builds the error for a Shopify call that produced no usable answer.
   * @param message - What went wrong.
   * @param details - The operation plus whatever Shopify answered.
   * @param details.operation - The provider operation that failed.
   * @param details.status - HTTP status of the response, if one arrived.
   * @param details.code - The failure's code (see {@link ShopifyApiError.code}).
   * @param details.requestId - Shopify's `X-Request-Id`, if a response arrived.
   * @param details.errors - The GraphQL `errors` entries.
   * @param details.userErrors - The `userErrors` entries.
   * @param details.body - The body of a non-2xx response.
   * @param details.cause - The underlying error (a network failure or timeout).
   */
  constructor(
    message: string,
    details: {
      operation: string
      status?: number
      code?: string
      requestId?: string
      errors?: ShopifyGraphqlErrorDetail[]
      userErrors?: ShopifyUserErrorDetail[]
      body?: unknown
      cause?: unknown
    },
  ) {
    super(message, details.cause === undefined ? undefined : { cause: details.cause })
    this.name = 'ShopifyApiError'
    this.operation = details.operation
    this.status = details.status
    this.code = details.code
    this.requestId = details.requestId
    this.errors = details.errors ?? []
    this.userErrors = details.userErrors ?? []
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
 * Only class-stable facts are reported — never the token, a secret, a search
 * query or customer data.
 * @param name - The failure class (e.g. `ShopifyHttp401`, `ShopifyGraphqlError`).
 * @param error - The error about to be thrown.
 * @returns The same error.
 */
export const failure = (name: string, error: ShopifyApiError): ShopifyApiError => {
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
export const invalidResponse = (operation: string, what: string): ShopifyApiError =>
  failure(
    'ShopifyInvalidResponse',
    new ShopifyApiError(`Shopify ${operation} returned an unexpected body: ${what}`, {
      operation,
    }),
  )
