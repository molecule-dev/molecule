/**
 * The Salesforce failure type and its telemetry reporting.
 *
 * @module
 */

import { trackBondFailure } from '@molecule/api-analytics'

/** The bond name reported to failure telemetry. */
const TELEMETRY_BOND = 'crm-salesforce'

/**
 * Salesforce gave no usable answer: a non-2xx response, a network failure or
 * timeout, a failed OAuth token request, or a body that is not what the
 * endpoint documents.
 *
 * `status` is the HTTP status (`undefined` when no response arrived),
 * `errorCode` is Salesforce's error code when the body carried one (e.g.
 * `REQUIRED_FIELD_MISSING`, `INVALID_FIELD`, `DUPLICATES_DETECTED`,
 * `REQUEST_LIMIT_EXCEEDED`, `INVALID_SESSION_ID`, or an OAuth error such as
 * `invalid_client`), and `fields` lists the fields Salesforce blamed.
 * Deliberately NOT tagged with `statusCode` / `errorKey`: the failure
 * describes OUR request to Salesforce, not the caller's request to the app,
 * so the API middleware must fall through to its generic 500 rather than
 * echo it.
 */
export class SalesforceApiError extends Error {
  /** HTTP status of the Salesforce response; `undefined` when none arrived. */
  readonly status: number | undefined
  /** Salesforce's error code from the body, when present. */
  readonly errorCode: string | undefined
  /** The fields Salesforce named in the error, when present. */
  readonly fields: string[] | undefined
  /** The provider operation that failed (e.g. `'upsertContact'`). */
  readonly operation: string
  /** The parsed response body (or the start of a non-JSON one), when a response arrived. */
  readonly body: unknown

  /**
   * Builds the error for a Salesforce call that produced no usable answer.
   * @param message - What went wrong.
   * @param details - The operation plus the response status, error code, fields, body and cause.
   * @param details.operation - The provider operation that failed.
   * @param details.status - HTTP status of the response, if one arrived.
   * @param details.errorCode - Salesforce's error code, if the body carried one.
   * @param details.fields - The fields Salesforce named, if any.
   * @param details.body - The parsed response body, if one arrived.
   * @param details.cause - The underlying error (a network failure or timeout).
   */
  constructor(
    message: string,
    details: {
      operation: string
      status?: number
      errorCode?: string
      fields?: string[]
      body?: unknown
      cause?: unknown
    },
  ) {
    super(message, details.cause === undefined ? undefined : { cause: details.cause })
    this.name = 'SalesforceApiError'
    this.operation = details.operation
    this.status = details.status
    this.errorCode = details.errorCode
    this.fields = details.fields
    this.body = details.body
  }
}

/**
 * Whether a value is a non-null, non-array object (a JSON object on the wire).
 * @param value - The parsed value.
 * @returns `true` for an object.
 */
export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * Reports a failure to bond telemetry and hands the error back to be thrown.
 * Only class-stable facts are reported — never a token, a record's fields or
 * an email.
 * @param name - The failure class (e.g. `SalesforceHttp400`, `SalesforceTimeout`).
 * @param error - The error about to be thrown.
 * @returns The same error.
 */
export const failure = (name: string, error: SalesforceApiError): SalesforceApiError => {
  trackBondFailure({
    bond: TELEMETRY_BOND,
    operation: error.operation,
    error: { name },
    ...(error.errorCode ? { detail: error.errorCode } : {}),
  })
  return error
}

/**
 * Builds (and reports) the error for a 2xx response whose body is not what
 * the endpoint documents.
 * @param operation - The provider operation.
 * @param response - The response that could not be read.
 * @param response.status - Its HTTP status.
 * @param response.body - Its parsed body.
 * @param what - What the body should have been (for the message).
 * @returns The error to throw.
 */
export const invalidResponse = (
  operation: string,
  response: { status: number; body: unknown },
  what: string,
): SalesforceApiError =>
  failure(
    'SalesforceInvalidResponse',
    new SalesforceApiError(`Salesforce ${operation} returned a body that is not ${what}`, {
      operation,
      status: response.status,
      body: response.body,
    }),
  )
