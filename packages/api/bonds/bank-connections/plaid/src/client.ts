/**
 * Plaid HTTP client — a thin `fetch` wrapper around Plaid's JSON REST API.
 *
 * @module
 */

// Side-effect import: registers this bond's secret definitions so the
// runtime registry is populated even when client.js is imported directly
// (not through the package barrel).
import './secrets.js'

import { trackBondFailure } from '@molecule/api-analytics'
import { configNotConfiguredError } from '@molecule/api-secrets'

import type { PlaidEnvironment } from './types.js'

/** Plaid's API host for each `PLAID_ENV` value. */
export const PLAID_BASE_URLS: Readonly<Record<PlaidEnvironment, string>> = {
  sandbox: 'https://sandbox.plaid.com',
  production: 'https://production.plaid.com',
}

/** The environment used when `PLAID_ENV` is not set. */
export const PLAID_DEFAULT_ENV: PlaidEnvironment = 'sandbox'

/** The Plaid API version every request pins with the `Plaid-Version` header. */
export const PLAID_API_VERSION = '2020-09-14'

/** How long one Plaid call may take before it is aborted, in milliseconds. */
export const PLAID_TIMEOUT_MS = 30_000

/** The bond id reported to `trackBondFailure`. */
const BOND_ID = 'bank-connections-plaid'

/** Hosts a plain-`http:` `PLAID_BASE_URL` may point at (a local test double). */
const LOCAL_HOSTS: ReadonlySet<string> = new Set(['localhost', '127.0.0.1', '[::1]'])

/**
 * A Plaid call failed: Plaid answered with an error (an expired bank login,
 * a revoked connection, bad API keys, a rate limit), no response arrived
 * (network failure, timeout), or the response was not the expected JSON.
 *
 * `code` is Plaid's `error_code` (e.g. `ITEM_LOGIN_REQUIRED`), `type` its
 * `error_type` (e.g. `ITEM_ERROR`), `status` the HTTP status (`undefined`
 * when no response arrived). The message never contains the access token or
 * `PLAID_SECRET`. Deliberately NOT tagged with `statusCode` / `errorKey`:
 * Plaid's status describes OUR request to Plaid, not the caller's request to
 * the app, so the API middleware falls through to its generic 500.
 */
export class PlaidApiError extends Error {
  /** The bond operation that failed (e.g. `transactionsSync`). */
  readonly operation: string
  /** HTTP status of Plaid's response; `undefined` when none arrived. */
  readonly status: number | undefined
  /** Plaid's `error_code`, when the response carried one. */
  readonly code: string | undefined
  /** Plaid's `error_type`, when the response carried one. */
  readonly type: string | undefined
  /** Plaid's `request_id` — quote it to Plaid support. */
  readonly requestId: string | undefined
  /** Plaid's end-user-safe `display_message`, when it sent one. */
  readonly displayMessage: string | undefined

  /**
   * Builds the error for a failed Plaid call.
   * @param message - What went wrong (already free of secrets).
   * @param details - The operation plus whatever Plaid reported.
   * @param details.operation - The bond operation that failed.
   * @param details.status - HTTP status of the response, if one arrived.
   * @param details.code - Plaid's `error_code`, if present.
   * @param details.type - Plaid's `error_type`, if present.
   * @param details.requestId - Plaid's `request_id`, if present.
   * @param details.displayMessage - Plaid's `display_message`, if present.
   * @param details.cause - The underlying error (a network failure or timeout).
   */
  constructor(
    message: string,
    details: {
      operation: string
      status?: number
      code?: string
      type?: string
      requestId?: string
      displayMessage?: string
      cause?: unknown
    },
  ) {
    super(message, details.cause === undefined ? undefined : { cause: details.cause })
    this.name = 'PlaidApiError'
    this.operation = details.operation
    this.status = details.status
    this.code = details.code
    this.type = details.type
    this.requestId = details.requestId
    this.displayMessage = details.displayMessage
  }
}

/**
 * Whether a value is a non-null, non-array object (a JSON object on the wire).
 * @param value - The parsed value.
 * @returns `true` for a plain object.
 */
export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * Reads a non-empty string property.
 * @param body - The JSON object.
 * @param key - The property to read.
 * @returns The string, or `undefined` when it is absent, empty or not a string.
 */
export const stringOf = (body: Record<string, unknown>, key: string): string | undefined => {
  const value = body[key]
  return typeof value === 'string' && value !== '' ? value : undefined
}

/**
 * Builds the tagged 503 error for a Plaid setting that is set but unusable.
 * @param key - The setting's environment variable.
 * @param reason - What is wrong and how to fix it.
 * @returns An Error tagged like `configNotConfiguredError`.
 */
const configInvalidError = (
  key: string,
  reason: string,
): Error & { statusCode: number; errorKey: string } =>
  Object.assign(new Error(`${key} is invalid — bank connections are disabled. ${reason}`), {
    statusCode: 503,
    errorKey: 'config.notConfigured',
  })

/**
 * Resolves the Plaid environment from `PLAID_ENV` (read on each call).
 * @returns `sandbox` or `production`.
 * @throws {Error} A tagged config error when `PLAID_ENV` names any other environment.
 */
export const resolvePlaidEnvironment = (): PlaidEnvironment => {
  const value = (process.env.PLAID_ENV ?? '').trim().toLowerCase()
  if (value === '') return PLAID_DEFAULT_ENV
  if (value === 'sandbox' || value === 'production') return value
  throw configInvalidError(
    'PLAID_ENV',
    "Set it to 'sandbox' (test banks and fake data) or 'production' (real banks); Plaid retired its 'development' environment in 2024.",
  )
}

/**
 * Resolves the API base URL on each call: `PLAID_BASE_URL` when set, else the
 * host for `PLAID_ENV`, without a trailing slash.
 * @returns The base URL.
 * @throws {Error} A tagged config error when `PLAID_BASE_URL` is not an https
 *   URL (plain http is allowed only for localhost) or `PLAID_ENV` is invalid.
 */
export const resolveBaseUrl = (): string => {
  const override = (process.env.PLAID_BASE_URL ?? '').trim()
  if (override === '') return PLAID_BASE_URLS[resolvePlaidEnvironment()]

  let url: URL
  try {
    url = new URL(override)
  } catch (error) {
    throw Object.assign(
      configInvalidError(
        'PLAID_BASE_URL',
        'Set it to an absolute URL such as https://sandbox.plaid.com.',
      ),
      { cause: error },
    )
  }
  const secure = url.protocol === 'https:'
  const local = url.protocol === 'http:' && LOCAL_HOSTS.has(url.hostname)
  if (!secure && !local) {
    throw configInvalidError(
      'PLAID_BASE_URL',
      'It must use https (plain http is allowed only for localhost), because every request carries PLAID_SECRET.',
    )
  }
  return override.replace(/\/+$/, '')
}

/**
 * Replaces every occurrence of each secret in a text with `[REDACTED]`.
 * @param text - Text that may echo a secret.
 * @param secrets - The values to hide; short or missing values are skipped.
 * @returns The text with the secrets hidden.
 */
export const redact = (text: string, secrets: ReadonlyArray<string | undefined>): string =>
  secrets.reduce<string>(
    (result, secret) =>
      secret && secret.length >= 8 ? result.split(secret).join('[REDACTED]') : result,
    text,
  )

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
    // Intentional: a non-JSON body (an HTML gateway page) is reported by the
    // caller from the HTTP status, so there is nothing to keep here.
    return undefined
  }
}

/**
 * Reports a failure to bond telemetry and hands the error back to be thrown.
 * Only class-stable facts are reported — never a token, a secret or a message.
 * @param name - The failure class (e.g. `PlaidHttp400`, `PlaidTimeout`).
 * @param error - The error about to be thrown.
 * @returns The same error.
 */
export const failure = (name: string, error: PlaidApiError): PlaidApiError => {
  trackBondFailure({
    bond: BOND_ID,
    operation: error.operation,
    error: { name },
    ...(error.code ? { detail: error.code } : {}),
  })
  return error
}

/**
 * Builds (and reports) the error for a 2xx response that lacks a field the
 * bond needs.
 * @param operation - The bond operation.
 * @param what - The missing or malformed field, for the message.
 * @param requestId - Plaid's `request_id`, when known.
 * @returns The error to throw.
 */
export const invalidResponse = (
  operation: string,
  what: string,
  requestId?: string,
): PlaidApiError =>
  failure(
    'PlaidInvalidResponse',
    new PlaidApiError(`Plaid ${operation} returned an unexpected response: ${what}`, {
      operation,
      ...(requestId ? { requestId } : {}),
    }),
  )

/**
 * One Plaid API call.
 */
export interface PlaidRequest {
  /** The bond operation, for errors and telemetry (e.g. `accountsGet`). */
  operation: string
  /** The endpoint path (e.g. `/accounts/get`). */
  path: string
  /** The JSON request body, without credentials (they go in headers). */
  body: Record<string, unknown>
  /** Extra values to hide from error messages (the access or public token). */
  redact?: ReadonlyArray<string | undefined>
}

/**
 * Sends one request to Plaid and returns the parsed JSON object.
 *
 * Credentials and the base URL are read from the environment INSIDE the call
 * — never at import time — and travel in the `PLAID-CLIENT-ID` /
 * `PLAID-SECRET` headers. Redirects are refused, so the secret is never
 * replayed to another host.
 *
 * @param request - The operation, path, body, and values to redact.
 * @returns The response's JSON object.
 * @throws {Error} A tagged config error when `PLAID_CLIENT_ID` / `PLAID_SECRET`
 *   is missing or `PLAID_ENV` / `PLAID_BASE_URL` is invalid.
 * @throws {PlaidApiError} When Plaid answered with an error, no response
 *   arrived, or the body was not a JSON object.
 */
export async function plaidRequest(request: PlaidRequest): Promise<Record<string, unknown>> {
  const clientId = (process.env.PLAID_CLIENT_ID ?? '').trim()
  if (!clientId) throw configNotConfiguredError('PLAID_CLIENT_ID', 'bank connections')
  const secret = (process.env.PLAID_SECRET ?? '').trim()
  if (!secret) throw configNotConfiguredError('PLAID_SECRET', 'bank connections')
  const baseUrl = resolveBaseUrl()

  const { operation } = request
  const hidden = [secret, ...(request.redact ?? [])]

  let response: Response
  let text: string
  try {
    response = await fetch(`${baseUrl}${request.path}`, {
      method: 'POST',
      redirect: 'error',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'PLAID-CLIENT-ID': clientId,
        'PLAID-SECRET': secret,
        'Plaid-Version': PLAID_API_VERSION,
      },
      body: JSON.stringify(request.body),
      signal: AbortSignal.timeout(PLAID_TIMEOUT_MS),
    })
    text = await response.text()
  } catch (error) {
    const timedOut = isRecord(error) && error.name === 'TimeoutError'
    throw failure(
      timedOut ? 'PlaidTimeout' : 'PlaidNetworkError',
      new PlaidApiError(
        timedOut
          ? `Plaid ${operation} timed out after ${PLAID_TIMEOUT_MS} ms`
          : `Plaid ${operation} failed before a response arrived`,
        { operation, cause: error },
      ),
    )
  }

  const parsed = parseJson(text)
  const body = isRecord(parsed) ? parsed : undefined
  const requestId = body ? stringOf(body, 'request_id') : undefined

  if (!response.ok) {
    const code = body ? stringOf(body, 'error_code') : undefined
    const type = body ? stringOf(body, 'error_type') : undefined
    const errorMessage = body ? stringOf(body, 'error_message') : undefined
    const displayMessage = body ? stringOf(body, 'display_message') : undefined
    const label = [type, code].filter(Boolean).join(' ')
    throw failure(
      `PlaidHttp${response.status}`,
      new PlaidApiError(
        redact(
          `Plaid ${operation} failed: HTTP ${response.status}${label ? ` ${label}` : ''}${
            errorMessage ? ` — ${errorMessage}` : ''
          }`,
          hidden,
        ),
        {
          operation,
          status: response.status,
          ...(code ? { code } : {}),
          ...(type ? { type } : {}),
          ...(requestId ? { requestId } : {}),
          ...(displayMessage ? { displayMessage: redact(displayMessage, hidden) } : {}),
        },
      ),
    )
  }

  if (!body) throw invalidResponse(operation, 'the body is not a JSON object', requestId)
  return body
}
