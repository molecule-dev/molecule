/**
 * Onfido REST client — a thin global-`fetch` wrapper with a timeout, the
 * Onfido token header, typed errors, and `bond.failure` telemetry.
 *
 * Internal module: not re-exported from the package barrel.
 *
 * @module
 */

import { trackBondFailure } from '@molecule/api-analytics'

import { OnfidoApiError, OnfidoRequestError } from './errors.js'
import type { OnfidoErrorBody } from './types.js'

/** Everything one request needs, resolved by the provider on each call. */
export interface OnfidoRequestConfig {
  /** Onfido API token, sent as `Authorization: Token token=…`. */
  apiToken: string
  /** API base URL including the version path, without a trailing slash. */
  baseUrl: string
  /** Request timeout in milliseconds. */
  timeoutMs: number
}

/** The capability id reported to `bond.failure` telemetry. */
const BOND_ID = 'kyc-onfido'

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
 * Narrows a parsed error response to Onfido's `{ error: { type, message, fields } }` shape.
 *
 * @param parsed - The parsed response body.
 * @returns The error body, or `undefined` when the body had no `error` object.
 */
const toErrorBody = (parsed: unknown): OnfidoErrorBody | undefined => {
  if (!isRecord(parsed) || !isRecord(parsed.error)) return undefined
  const { type, message, fields } = parsed.error
  return {
    type: typeof type === 'string' ? type : undefined,
    message: typeof message === 'string' ? message : undefined,
    fields: isRecord(fields) ? fields : undefined,
  }
}

/**
 * Builds the class-stable failure name reported to `bond.failure` telemetry.
 *
 * @param error - The thrown value.
 * @returns `OnfidoHttp<status>`, `OnfidoTimeout`, `OnfidoNetwork`,
 *   `OnfidoInvalidResponse`, or `OnfidoError`.
 */
const failureName = (error: unknown): string => {
  if (error instanceof OnfidoApiError) return `OnfidoHttp${error.status}`
  if (error instanceof OnfidoRequestError) {
    if (error.code === 'timeout') return 'OnfidoTimeout'
    if (error.code === 'network') return 'OnfidoNetwork'
    return 'OnfidoInvalidResponse'
  }
  return 'OnfidoError'
}

/**
 * Sends one request and returns the parsed JSON object.
 *
 * @param operation - Bond operation label used in errors.
 * @param method - HTTP method.
 * @param path - API path beginning with `/` (already URL-encoded).
 * @param config - Resolved request configuration.
 * @param body - JSON request body, for POSTs.
 * @returns The parsed response object.
 */
const send = async (
  operation: string,
  method: 'GET' | 'POST',
  path: string,
  config: OnfidoRequestConfig,
  body: Record<string, unknown> | undefined,
): Promise<Record<string, unknown>> => {
  const headers: Record<string, string> = {
    Authorization: `Token token=${config.apiToken}`,
    Accept: 'application/json',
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
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'error',
      signal: controller.signal,
    })
    status = response.status
    ok = response.ok
    text = await response.text()
  } catch (error) {
    throw new OnfidoRequestError(
      operation,
      controller.signal.aborted ? 'timeout' : 'network',
      error,
    )
  } finally {
    clearTimeout(timer)
  }

  const parsed = parseJson(text)
  if (!ok) throw new OnfidoApiError(operation, status, toErrorBody(parsed))
  if (!isRecord(parsed)) throw new OnfidoRequestError(operation, 'invalid_response')
  return parsed
}

/**
 * Reports a failed Onfido call to `bond.failure` telemetry with a
 * class-stable name and, when known, Onfido's error type as `detail`.
 *
 * @param operation - Bond operation label.
 * @param error - The thrown value.
 */
const reportFailure = (operation: string, error: unknown): void => {
  const code =
    error instanceof OnfidoApiError || error instanceof OnfidoRequestError ? error.code : undefined
  trackBondFailure({
    bond: BOND_ID,
    operation,
    error: { name: failureName(error) },
    ...(code ? { detail: code } : {}),
  })
}

/**
 * Sends one Onfido request. Every failure (HTTP error, timeout, network
 * error, unusable response) is reported to `bond.failure` telemetry with a
 * class-stable name before it is rethrown.
 *
 * @param operation - Bond operation label used in errors and telemetry.
 * @param method - HTTP method.
 * @param path - API path beginning with `/` (already URL-encoded).
 * @param config - Resolved request configuration.
 * @param body - JSON request body, for POSTs.
 * @returns The parsed response object.
 */
export const onfidoRequest = async (
  operation: string,
  method: 'GET' | 'POST',
  path: string,
  config: OnfidoRequestConfig,
  body?: Record<string, unknown>,
): Promise<Record<string, unknown>> => {
  try {
    return await send(operation, method, path, config, body)
  } catch (error) {
    reportFailure(operation, error)
    throw error
  }
}

/**
 * Builds (and reports to telemetry) the error for a 2xx Onfido response that
 * lacks a field the bond needs, such as the created object's `id`.
 *
 * @param operation - Bond operation label.
 * @returns The error to throw.
 */
export const invalidResponse = (operation: string): OnfidoRequestError => {
  const error = new OnfidoRequestError(operation, 'invalid_response')
  reportFailure(operation, error)
  return error
}

/**
 * Reports a refused inbound webhook to `bond.failure` telemetry, so a
 * misconfigured `ONFIDO_WEBHOOK_TOKEN` (every webhook failing its signature)
 * is visible instead of silent.
 *
 * @param name - Class-stable failure name (e.g. `OnfidoWebhookSignatureMismatch`).
 */
export const trackWebhookFailure = (name: string): void => {
  trackBondFailure({ bond: BOND_ID, operation: 'processWebhook', error: { name } })
}
