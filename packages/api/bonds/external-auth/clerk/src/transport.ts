/**
 * INTERNAL HTTP transport for the Clerk integration — a thin `fetch` wrapper
 * shared by the JWKS fetch and the Backend API client, plus the one place
 * failures are reported to telemetry. Deliberately NOT re-exported from the
 * package barrel (`src/index.ts`).
 *
 * @module
 */

// Side-effect import: registers this bond's secret definitions so the
// runtime registry is populated even when this module is imported directly
// (not through the package barrel).
import './secrets.js'

import { trackBondFailure } from '@molecule/api-analytics'

import { CLERK_REQUEST_TIMEOUT_MS } from './constants.js'
import { ClerkApiError } from './errors.js'
import type { ClerkErrorBody, ClerkHttpMethod } from './types.js'

/** This bond's id in `bond.failure` telemetry: the package name without the `@molecule/api-` scope. */
const BOND = 'external-auth-clerk'

/**
 * One HTTP request to Clerk.
 */
export interface ClerkHttpRequest {
  /**
   * The HTTP method.
   */
  method: ClerkHttpMethod

  /**
   * The absolute URL.
   */
  url: string

  /**
   * The secret key to send as `Authorization: Bearer`. Left out for the public JWKS URL.
   */
  bearer?: string

  /**
   * The JSON request body.
   */
  body?: unknown
}

/**
 * A 2xx response from Clerk.
 */
export interface ClerkHttpResponse {
  /**
   * The HTTP status.
   */
  status: number

  /**
   * The parsed JSON body, or `undefined` when the body was empty or not JSON.
   */
  data: unknown
}

/**
 * Whether a value is a JSON object on the wire (a non-null, non-array object).
 * @param value - The parsed value.
 * @returns `true` for a plain object.
 */
export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * Narrows a parsed value to an array without trusting what it holds.
 * @param value - The parsed value.
 * @returns The array, or `undefined` when the value is not one.
 */
export const asArray = (value: unknown): unknown[] | undefined =>
  Array.isArray(value) ? value : undefined

/**
 * Reads a string field off the wire.
 * @param value - The parsed value.
 * @returns The string, or `undefined` when the value is not a non-empty string.
 */
export const asString = (value: unknown): string | undefined =>
  typeof value === 'string' && value.length > 0 ? value : undefined

/**
 * Parses a response body as JSON, tolerating an empty or non-JSON body.
 * @param text - The raw response text.
 * @returns The parsed value, or `undefined` when the body is empty or not JSON.
 */
const parseJson = (text: string): unknown => {
  if (!text) return undefined
  try {
    return JSON.parse(text)
  } catch (_error) {
    // Intentional: a non-JSON body (an HTML gateway page, plain text) is
    // reported by the caller via the raw text, so there is nothing to log here.
    return undefined
  }
}

/**
 * Narrows a parsed error response to Clerk's `{ errors, clerk_trace_id }` shape.
 * @param parsed - The parsed response body.
 * @returns The error body, or `undefined` when the body does not carry an `errors` array.
 */
const toErrorBody = (parsed: unknown): ClerkErrorBody | undefined => {
  if (!isRecord(parsed)) return undefined
  const errors = asArray(parsed.errors)
  if (!errors) return undefined
  return {
    errors: errors.filter(isRecord).map((entry) => ({
      code: asString(entry.code),
      message: asString(entry.message),
      long_message: asString(entry.long_message),
    })),
    clerk_trace_id: asString(parsed.clerk_trace_id),
  }
}

/**
 * Sends one request to Clerk and parses the JSON response. Does not report failures: the caller
 * owns the operation name and reports once with {@link reportFailure}.
 *
 * A redirect is an error rather than followed, so the secret key is never replayed to another
 * host and signing keys are never read from one.
 *
 * @param request - The request.
 * @returns The status and parsed body of a 2xx response.
 * @throws {ClerkApiError} When Clerk answers with a non-2xx status.
 */
export const sendJson = async (request: ClerkHttpRequest): Promise<ClerkHttpResponse> => {
  const headers: Record<string, string> = { Accept: 'application/json' }
  if (request.bearer) headers.Authorization = `Bearer ${request.bearer}`
  const init: RequestInit = {
    method: request.method,
    redirect: 'error',
    headers,
    signal: AbortSignal.timeout(CLERK_REQUEST_TIMEOUT_MS),
  }
  if (request.body !== undefined) {
    headers['Content-Type'] = 'application/json'
    init.body = JSON.stringify(request.body)
  }

  const response = await fetch(request.url, init)
  const text = await response.text()
  const parsed = parseJson(text)

  if (!response.ok) {
    throw new ClerkApiError(response.status, toErrorBody(parsed), text)
  }

  return { status: response.status, data: parsed }
}

/**
 * The class-stable name a failure is reported under. Never the error's own message: a Clerk
 * message can quote an email address or a user id.
 * @param error - The thrown value.
 * @returns `ClerkHttp<status>` for a Clerk response, `ClerkNotConfigured` for a missing or invalid setting, `ClerkError` for anything else (network failure, timeout).
 */
const failureName = (error: unknown): string => {
  if (error instanceof ClerkApiError) return `ClerkHttp${error.status}`
  if (error instanceof Error && 'errorKey' in error && error.errorKey === 'config.notConfigured') {
    return 'ClerkNotConfigured'
  }
  return 'ClerkError'
}

/**
 * Reports a failed Clerk operation to telemetry (`bond.failure`). Never throws; call it once per
 * failure, right before rethrowing.
 * @param operation - What the bond was doing (`getJwks`, `getUser`, ...).
 * @param error - The thrown value.
 */
export const reportFailure = (operation: string, error: unknown): void => {
  trackBondFailure({ bond: BOND, operation, error: { name: failureName(error) } })
}

/**
 * Runs one Clerk operation, reporting a failure once before rethrowing it.
 * @param operation - What the bond is doing, as telemetry names it.
 * @param run - The operation.
 * @returns What the operation resolves with.
 */
export const tracked = async <T>(operation: string, run: () => Promise<T>): Promise<T> => {
  try {
    return await run()
  } catch (error) {
    reportFailure(operation, error)
    throw error
  }
}
