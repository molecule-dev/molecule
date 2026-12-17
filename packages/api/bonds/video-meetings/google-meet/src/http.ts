/**
 * The bond's single vendor boundary: every Google request (Calendar API and OAuth token
 * endpoint) goes through {@link sendVendorRequest}, which refuses redirects, normalizes
 * errors into {@link GoogleMeetApiError}, and reports each vendor failure with
 * `trackBondFailure` before throwing.
 *
 * Internal module — not re-exported from the package barrel.
 *
 * @module
 */

import { trackBondFailure } from '@molecule/api-analytics'

import { GoogleMeetApiError, type GoogleMeetErrorSource } from './errors.js'
import type { GoogleMeetErrorBody } from './types.js'

/** The bond id reported to `trackBondFailure` (package name without `@molecule/api-`). */
export const BOND_ID = 'video-meetings-google-meet'

/**
 * Whether a value is a non-null, non-array object (a JSON object on the wire).
 * @param value - The parsed value.
 * @returns `true` for a plain object.
 */
export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * Reads a string-valued field.
 * @param value - The field value.
 * @returns The string, or `undefined` for any other type.
 */
export const stringField = (value: unknown): string | undefined =>
  typeof value === 'string' ? value : undefined

/**
 * Parses a response body as JSON, tolerating an empty or non-JSON body.
 * @param text - The raw response text.
 * @returns The parsed value, or `undefined` when the body is empty or not JSON.
 */
export const parseJson = (text: string): unknown => {
  if (!text) return undefined
  try {
    return JSON.parse(text)
  } catch (_error) {
    // Intentional: a non-JSON body (an HTML gateway page, plain text) is reported by the
    // caller through the raw text, so there is nothing to log here.
    return undefined
  }
}

/**
 * Narrows a parsed error response to {@link GoogleMeetErrorBody}. Understands the Calendar
 * API shape (`{ error: { message, status, errors: [{ reason }] } }`) and the OAuth shape
 * (`{ error, error_description }`).
 * @param parsed - The parsed response body.
 * @returns The error body, or `undefined` when the body was not a JSON object.
 */
export const toErrorBody = (parsed: unknown): GoogleMeetErrorBody | undefined => {
  if (!isRecord(parsed)) return undefined
  const error = parsed.error
  if (isRecord(error)) {
    const first = Array.isArray(error.errors) ? error.errors.find(isRecord) : undefined
    return {
      message: stringField(error.message),
      reason: stringField(first?.reason),
      status: stringField(error.status),
    }
  }
  return {
    message: stringField(parsed.error_description) ?? stringField(parsed.message),
    reason: stringField(error),
    status: undefined,
  }
}

/** One request through the vendor boundary. */
export interface VendorRequest<T> {
  /** Which Google endpoint is called (labels thrown errors). */
  source: GoogleMeetErrorSource
  /** The bond operation reported to `trackBondFailure` (`createMeeting`, `authenticate`, …). */
  operation: string
  /** Absolute request URL. */
  url: string
  /** `fetch` init (method, headers, body). `redirect` is always forced to `'error'`. */
  init: RequestInit
  /** The `fetch` implementation to call. */
  fetchImpl: typeof fetch
  /**
   * Validates and narrows a 2xx response body. Returning `undefined` marks the body as
   * unusable, which throws a tracked {@link GoogleMeetApiError} with reason `invalidResponse`.
   */
  parse: (data: unknown) => T | undefined
  /** When `true`, a 404 or 410 resolves to `undefined` (untracked) instead of throwing. */
  allowMissing?: boolean
}

/**
 * Records a vendor HTTP failure and returns the error to throw.
 * @param operation - The bond operation.
 * @param error - The normalized error.
 * @returns The same error.
 */
const trackedHttpError = (operation: string, error: GoogleMeetApiError): GoogleMeetApiError => {
  trackBondFailure({
    bond: BOND_ID,
    operation,
    error: { name: `GoogleMeetHttp${error.status}` },
    ...(error.code ? { detail: error.code } : {}),
  })
  return error
}

/**
 * Sends one request to Google. Network failures and non-2xx responses are reported with
 * `trackBondFailure` (classed by HTTP status, never with request content) and rethrown;
 * redirects are refused so a bearer token never follows a `Location` header elsewhere.
 *
 * @param request - The request description, with `allowMissing: true`.
 * @returns The parsed body, or `undefined` for a 404/410.
 * @throws {GoogleMeetApiError} On another non-2xx response or an unusable 2xx body.
 */
export function sendVendorRequest<T>(
  request: VendorRequest<T> & { allowMissing: true },
): Promise<T | undefined>
/**
 * Sends one request to Google (see the overload above); every non-2xx response throws.
 *
 * @param request - The request description.
 * @returns The parsed body.
 * @throws {GoogleMeetApiError} On a non-2xx response or an unusable 2xx body.
 */
export function sendVendorRequest<T>(
  request: VendorRequest<T> & { allowMissing?: false },
): Promise<T>
/**
 * Implementation of {@link sendVendorRequest}.
 *
 * @param request - The request description.
 * @returns The parsed body, or `undefined` for an allowed 404/410.
 * @throws {GoogleMeetApiError} On a non-2xx response or an unusable 2xx body.
 */
export async function sendVendorRequest<T>(request: VendorRequest<T>): Promise<T | undefined> {
  let response: Response
  let text: string
  try {
    response = await request.fetchImpl(request.url, { ...request.init, redirect: 'error' })
    text = await response.text()
  } catch (error) {
    trackBondFailure({ bond: BOND_ID, operation: request.operation, error })
    throw error
  }

  const parsed = parseJson(text)
  if (!response.ok) {
    if (request.allowMissing && (response.status === 404 || response.status === 410)) {
      return undefined
    }
    throw trackedHttpError(
      request.operation,
      new GoogleMeetApiError(request.source, response.status, toErrorBody(parsed), text),
    )
  }

  const data = request.parse(parsed)
  if (data === undefined) {
    throw trackedHttpError(
      request.operation,
      new GoogleMeetApiError(
        request.source,
        response.status,
        { message: 'unexpected response body', reason: 'invalidResponse', status: undefined },
        text,
      ),
    )
  }
  return data
}
