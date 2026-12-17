/**
 * Persona REST client — a thin global-`fetch` wrapper with a timeout, the
 * standard Persona headers, typed errors, and `bond.failure` telemetry.
 *
 * Internal module: not re-exported from the package barrel.
 *
 * @module
 */

import { trackBondFailure } from '@molecule/api-analytics'

import { PersonaApiError, PersonaRequestError } from './errors.js'
import type { PersonaErrorBody, PersonaErrorItem } from './types.js'

/** Everything one request needs, resolved by the provider on each call. */
export interface PersonaRequestConfig {
  /** Persona API key, sent as a Bearer token. */
  apiKey: string
  /** API base URL without a trailing slash. */
  baseUrl: string
  /** `Persona-Version` header value. */
  apiVersion: string
  /** Request timeout in milliseconds. */
  timeoutMs: number
}

/**
 * Whether a value is a non-null, non-array object (a JSON object on the wire).
 *
 * @param value - The value to test.
 * @returns `true` for a plain object.
 */
export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * Parses a response body as JSON, tolerating an empty or non-JSON body.
 *
 * @param text - The raw response text.
 * @returns The parsed value, or `undefined` when the body is empty or not JSON.
 */
const parseJson = (text: string): unknown => {
  if (!text) return undefined
  try {
    return JSON.parse(text)
  } catch (_error) {
    // Intentional: a non-JSON body (an HTML gateway page) is classified by
    // the caller from the HTTP status, so there is nothing to keep here.
    return undefined
  }
}

/**
 * Narrows a parsed error response to Persona's `{ errors: [{ title, details }] }` shape,
 * keeping only string `title` / `details` fields.
 *
 * @param parsed - The parsed response body.
 * @returns The error body, or `undefined` when the body had no `errors` array.
 */
const toErrorBody = (parsed: unknown): PersonaErrorBody | undefined => {
  if (!isRecord(parsed) || !Array.isArray(parsed.errors)) return undefined
  const errors: PersonaErrorItem[] = []
  for (const item of parsed.errors) {
    if (!isRecord(item)) continue
    errors.push({
      title: typeof item.title === 'string' ? item.title : undefined,
      details: typeof item.details === 'string' ? item.details : undefined,
    })
  }
  return { errors }
}

/**
 * Builds the class-stable failure name reported to `bond.failure` telemetry.
 *
 * @param error - The thrown value.
 * @returns `PersonaHttp<status>`, `PersonaTimeout`, `PersonaNetwork`,
 *   `PersonaInvalidResponse`, or `PersonaError`.
 */
const failureName = (error: unknown): string => {
  if (error instanceof PersonaApiError) return `PersonaHttp${error.status}`
  if (error instanceof PersonaRequestError) {
    if (error.code === 'timeout') return 'PersonaTimeout'
    if (error.code === 'network') return 'PersonaNetwork'
    return 'PersonaInvalidResponse'
  }
  return 'PersonaError'
}

/**
 * Sends one request and returns the parsed JSON object.
 *
 * @param operation - Bond operation label used in errors.
 * @param method - HTTP method.
 * @param path - API path beginning with `/`.
 * @param config - Resolved request configuration.
 * @param body - JSON request body, for POSTs that carry one.
 * @returns The parsed response object.
 */
const send = async (
  operation: string,
  method: 'GET' | 'POST',
  path: string,
  config: PersonaRequestConfig,
  body: Record<string, unknown> | undefined,
): Promise<Record<string, unknown>> => {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${config.apiKey}`,
    Accept: 'application/json',
    'Persona-Version': config.apiVersion,
    // Pin the response casing: an API key can carry a different default.
    'Key-Inflection': 'kebab',
  }
  if (body !== undefined) headers['Content-Type'] = 'application/json'

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), config.timeoutMs)
  let status: number
  let ok: boolean
  let text: string
  try {
    const response = await fetch(`${config.baseUrl}${path}`, {
      method,
      // Never follow a redirect with the API key attached.
      redirect: 'error',
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: controller.signal,
    })
    status = response.status
    ok = response.ok
    text = await response.text()
  } catch (error) {
    throw new PersonaRequestError(
      operation,
      controller.signal.aborted ? 'timeout' : 'network',
      error,
    )
  } finally {
    clearTimeout(timer)
  }

  const parsed = parseJson(text)
  if (!ok) throw new PersonaApiError(operation, status, toErrorBody(parsed))
  if (!isRecord(parsed)) throw new PersonaRequestError(operation, 'invalid_response')
  return parsed
}

/**
 * Performs a Persona API request. Every failure — an HTTP error status, a
 * timeout, a network error, or an unusable 2xx body — is reported once to
 * `bond.failure` telemetry (`bond: 'kyc-persona'`) and then rethrown
 * unchanged as a {@link PersonaApiError} or {@link PersonaRequestError}.
 *
 * @param operation - Bond operation label (`createSession`, `getStatus`, …).
 * @param method - HTTP method.
 * @param path - API path beginning with `/`.
 * @param config - Resolved request configuration.
 * @param body - JSON request body, for POSTs that carry one.
 * @returns The parsed response object.
 */
export const personaRequest = async (
  operation: string,
  method: 'GET' | 'POST',
  path: string,
  config: PersonaRequestConfig,
  body?: Record<string, unknown>,
): Promise<Record<string, unknown>> => {
  try {
    return await send(operation, method, path, config, body)
  } catch (error) {
    trackBondFailure({ bond: 'kyc-persona', operation, error: { name: failureName(error) } })
    throw error
  }
}

/**
 * Reports a Persona response that was accepted at the HTTP level but is
 * unusable (e.g. no inquiry id), then returns the error for the caller to
 * throw.
 *
 * @param operation - Bond operation label.
 * @returns The error to throw.
 */
export const invalidResponse = (operation: string): PersonaRequestError => {
  const error = new PersonaRequestError(operation, 'invalid_response')
  trackBondFailure({ bond: 'kyc-persona', operation, error: { name: failureName(error) } })
  return error
}
