/**
 * INTERNAL HTTP plumbing shared by the signing-key fetch and the Management
 * API client — deliberately NOT re-exported from the package barrel. One
 * `fetch` wrapper that turns a non-2xx response into an `Auth0ApiError`, and
 * one wrapper that reports a failed vendor operation before rethrowing it.
 */
import { trackBondFailure } from '@molecule/api-analytics'

import { AUTH0_REQUEST_TIMEOUT_MS, Auth0ApiError } from './transport.js'
import type { Auth0ErrorBody } from './types.js'

/** This bond's id in `bond.failure` telemetry. */
export const BOND_ID = 'external-auth-auth0'

/** The longest slice of a non-JSON error body quoted in an error message. */
const MAX_QUOTED_BODY_LENGTH = 200

/**
 * One request to Auth0.
 */
export interface Auth0Request {
  /** HTTP method. */
  method: string
  /** Request headers. */
  headers: Record<string, string>
  /** Serialized request body, when there is one. */
  body?: string
}

/**
 * A 2xx response from Auth0.
 */
export interface Auth0Response {
  /** HTTP status (2xx). */
  status: number
  /** The parsed JSON body, or `undefined` when the body was empty or not JSON. */
  body: unknown
}

/**
 * Whether a value is a non-null, non-array object (a JSON object on the wire).
 * @param value - The parsed value.
 * @returns `true` for a plain object.
 */
export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * Parses text as JSON, tolerating an empty or non-JSON input.
 * @param text - The raw text.
 * @returns The parsed value, or `undefined` when the text is empty or not JSON.
 */
export const parseJson = (text: string): unknown => {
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
 * Reads a string field.
 * @param value - The field's value.
 * @returns The string, or `undefined` for any other type.
 */
export const asString = (value: unknown): string | undefined =>
  typeof value === 'string' ? value : undefined

/**
 * Narrows a parsed error response to the fields Auth0's two error shapes use.
 * @param parsed - The parsed response body.
 * @returns The error body, or `undefined` when the body was not a JSON object.
 */
const toErrorBody = (parsed: unknown): Auth0ErrorBody | undefined => {
  if (!isRecord(parsed)) return undefined
  return {
    statusCode: typeof parsed.statusCode === 'number' ? parsed.statusCode : undefined,
    error: asString(parsed.error),
    message: asString(parsed.message),
    errorCode: asString(parsed.errorCode),
    error_description: asString(parsed.error_description),
  }
}

/**
 * Sends one request to Auth0 and reads the response as JSON. Redirects are
 * refused, so credentials are never replayed to another host.
 *
 * @param url - The absolute URL.
 * @param request - Method, headers and body.
 * @returns The status and parsed body of a 2xx response.
 * @throws {Auth0ApiError} When Auth0 answers with a non-2xx status.
 */
export async function sendRequest(url: string, request: Auth0Request): Promise<Auth0Response> {
  const response = await fetch(url, {
    ...request,
    redirect: 'error',
    signal: AbortSignal.timeout(AUTH0_REQUEST_TIMEOUT_MS),
  })
  const text = await response.text()
  const parsed = parseJson(text)

  if (!response.ok) {
    const body = toErrorBody(parsed)
    throw new Auth0ApiError({
      status: response.status,
      // In a Management API body (the one with `statusCode`) `error` is only
      // the status text; in an Authentication API body it is the error code.
      code: body?.errorCode ?? (body?.statusCode === undefined ? body?.error : undefined),
      message:
        body?.message ??
        body?.error_description ??
        (text.trim().slice(0, MAX_QUOTED_BODY_LENGTH) || 'no response body'),
      body,
    })
  }

  return { status: response.status, body: parsed }
}

/**
 * Runs one vendor operation and, when it fails, emits `bond.failure` before
 * rethrowing. Only a class-stable name and Auth0's error code are reported —
 * never a URL, a token or a response body.
 *
 * @param operation - What the bond was doing (`getJwks`, `getManagementToken`, …).
 * @param run - The operation.
 * @returns Whatever the operation resolves with.
 */
export async function reportFailure<T>(operation: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run()
  } catch (error) {
    const known = error instanceof Auth0ApiError
    trackBondFailure({
      bond: BOND_ID,
      operation,
      error: { name: known ? `Auth0Http${error.status}` : 'Auth0Error' },
      ...(known && error.code ? { detail: error.code } : {}),
    })
    throw error
  }
}
