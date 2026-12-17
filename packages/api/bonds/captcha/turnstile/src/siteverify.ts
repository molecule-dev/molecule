/**
 * Cloudflare Turnstile HTTP client — a thin `fetch` wrapper around
 * `POST /siteverify`.
 *
 * @module
 */

// Side-effect import: registers this bond's secret definitions so the
// runtime registry is populated even when siteverify.js is imported directly
// (not through the package barrel).
import './secrets.js'

import { trackBondFailure } from '@molecule/api-analytics'
import { configNotConfiguredError } from '@molecule/api-secrets'

import type { TurnstileSiteverifyRequest, TurnstileSiteverifyResponse } from './types.js'

/** Turnstile's siteverify API base URL. Override with `TURNSTILE_BASE_URL`. */
export const TURNSTILE_DEFAULT_BASE_URL = 'https://challenges.cloudflare.com/turnstile/v0'

/** How long one siteverify call may take before it is aborted, in milliseconds. */
export const TURNSTILE_TIMEOUT_MS = 10_000

/**
 * Failure codes that say nothing about the visitor's token: the secret key is
 * wrong or Turnstile itself failed. Cloudflare answers the secret ones with
 * HTTP 400; they are listed so a 200 carrying one is treated the same way.
 */
const NO_VERDICT_CODES: ReadonlySet<string> = new Set([
  'missing-input-secret',
  'invalid-input-secret',
  'internal-error',
])

/**
 * Turnstile gave no verdict on the token: a non-2xx response, a network
 * failure or timeout, an unreadable body, or a rejected secret key.
 *
 * `status` is the HTTP status (`undefined` when no response arrived), `code`
 * is Turnstile's first error code when the body carried one (e.g.
 * `invalid-input-secret`), and `body` is the parsed response body. Deliberately
 * NOT tagged with `statusCode` / `errorKey`: Turnstile's status describes OUR
 * request to Cloudflare (a 400 is a bad secret key), not the caller's request
 * to the app, so the API middleware must fall through to its generic 500
 * rather than echo it.
 */
export class TurnstileApiError extends Error {
  /** HTTP status of the Turnstile response; `undefined` when none arrived. */
  readonly status: number | undefined
  /** Turnstile's first error code from the body, when present. */
  readonly code: string | undefined
  /** The parsed response body (or the start of a non-JSON one), when a response arrived. */
  readonly body: unknown

  /**
   * Builds the error for a siteverify call that produced no verdict.
   * @param message - What went wrong.
   * @param details - The response status, first error code, body, and underlying cause.
   * @param details.status - HTTP status of the response, if one arrived.
   * @param details.code - Turnstile's first error code, if the body carried one.
   * @param details.body - The parsed response body, if one arrived.
   * @param details.cause - The underlying error (a network failure or timeout).
   */
  constructor(
    message: string,
    details: { status?: number; code?: string; body?: unknown; cause?: unknown } = {},
  ) {
    super(message, details.cause === undefined ? undefined : { cause: details.cause })
    this.name = 'TurnstileApiError'
    this.status = details.status
    this.code = details.code
    this.body = details.body
  }
}

/**
 * Whether a value is a non-null object (a JSON object on the wire).
 * @param value - The parsed value.
 * @returns `true` for a plain object.
 */
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null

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
 * Reads a non-empty string property from a parsed body.
 * @param body - The parsed JSON object.
 * @param key - The property to read.
 * @returns The string, or `undefined` when it is absent, empty or not a string.
 */
const stringOf = (body: Record<string, unknown>, key: string): string | undefined => {
  const value = body[key]
  return typeof value === 'string' && value !== '' ? value : undefined
}

/**
 * Reads Turnstile's `error-codes` array from a parsed body.
 * @param parsed - The parsed response body.
 * @returns The error codes; empty when the body has none.
 */
const errorCodesOf = (parsed: unknown): string[] => {
  if (!isRecord(parsed)) return []
  const codes = parsed['error-codes']
  return Array.isArray(codes)
    ? codes.filter((code): code is string => typeof code === 'string')
    : []
}

/**
 * Resolves the API base URL from the environment on each call (late secrets
 * resolution is honored), trimming any trailing slash.
 * @returns The base URL without a trailing slash.
 */
const resolveBaseUrl = (): string =>
  (process.env.TURNSTILE_BASE_URL || TURNSTILE_DEFAULT_BASE_URL).replace(/\/+$/, '')

/**
 * Reports a no-verdict failure to bond telemetry and hands the error back to
 * be thrown. Only class-stable facts are reported — never the token or secret.
 * @param name - The failure class (e.g. `TurnstileHttp400`, `TurnstileTimeout`).
 * @param error - The error about to be thrown.
 * @returns The same error.
 */
const failure = (name: string, error: TurnstileApiError): TurnstileApiError => {
  trackBondFailure({
    bond: 'captcha-turnstile',
    operation: 'verify',
    error: { name },
    ...(error.code ? { detail: error.code } : {}),
  })
  return error
}

/**
 * Asks Turnstile whether a response token is valid.
 *
 * The environment is read INSIDE the call — never at import time — so a
 * `TURNSTILE_SECRET_KEY` / `TURNSTILE_BASE_URL` resolved into `process.env`
 * after this module is imported is the value used on the next verification.
 * An empty token is answered locally with `missing-input-response` (the code
 * Turnstile itself returns) without a network call.
 *
 * @param request - The token plus optional client IP and idempotency key.
 * @returns Turnstile's verdict on the token.
 * @throws {Error} A tagged config-missing error when `TURNSTILE_SECRET_KEY` is not set.
 * @throws {TurnstileApiError} When Turnstile gave no verdict (non-2xx, network
 *   failure, timeout, unreadable body, or a rejected secret key).
 */
export async function siteverify(
  request: TurnstileSiteverifyRequest,
): Promise<TurnstileSiteverifyResponse> {
  const secret = process.env.TURNSTILE_SECRET_KEY
  if (!secret) {
    // Tagged config-missing error → clean 503 + 'config.notConfigured'
    // instead of an opaque Turnstile 400 for a request with no secret.
    throw configNotConfiguredError('TURNSTILE_SECRET_KEY', 'CAPTCHA verification')
  }

  if (typeof request.response !== 'string' || request.response.trim() === '') {
    return { success: false, errorCodes: ['missing-input-response'] }
  }

  const form = new URLSearchParams({ secret, response: request.response })
  if (request.remoteip) form.set('remoteip', request.remoteip)
  if (request.idempotency_key) form.set('idempotency_key', request.idempotency_key)

  let response: Response
  let text: string
  try {
    response = await fetch(`${resolveBaseUrl()}/siteverify`, {
      method: 'POST',
      redirect: 'error',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: form.toString(),
      signal: AbortSignal.timeout(TURNSTILE_TIMEOUT_MS),
    })
    text = await response.text()
  } catch (error) {
    const timedOut = isRecord(error) && error.name === 'TimeoutError'
    throw failure(
      timedOut ? 'TurnstileTimeout' : 'TurnstileNetworkError',
      new TurnstileApiError(
        timedOut
          ? `Turnstile siteverify timed out after ${TURNSTILE_TIMEOUT_MS} ms`
          : 'Turnstile siteverify request failed before a response arrived',
        { cause: error },
      ),
    )
  }

  const parsed = parseJson(text)
  const errorCodes = errorCodesOf(parsed)
  const body = parsed ?? (text.slice(0, 500) || undefined)
  const codeList = errorCodes.length > 0 ? ` (${errorCodes.join(', ')})` : ''

  if (!response.ok) {
    throw failure(
      `TurnstileHttp${response.status}`,
      new TurnstileApiError(`Turnstile API error ${response.status}${codeList}`, {
        status: response.status,
        code: errorCodes[0],
        body,
      }),
    )
  }

  if (!isRecord(parsed) || typeof parsed.success !== 'boolean') {
    throw failure(
      'TurnstileInvalidResponse',
      new TurnstileApiError('Turnstile siteverify returned a body that is not a verdict', {
        status: response.status,
        body,
      }),
    )
  }

  const noVerdictCode = errorCodes.find((code) => NO_VERDICT_CODES.has(code))
  if (!parsed.success && noVerdictCode) {
    throw failure(
      'TurnstileNoVerdict',
      new TurnstileApiError(`Turnstile could not verify the token${codeList}`, {
        status: response.status,
        code: noVerdictCode,
        body,
      }),
    )
  }

  const challengeTs = stringOf(parsed, 'challenge_ts')
  const hostname = stringOf(parsed, 'hostname')
  const action = stringOf(parsed, 'action')
  const cdata = stringOf(parsed, 'cdata')
  return {
    success: parsed.success,
    errorCodes,
    ...(challengeTs ? { challengeTs } : {}),
    ...(hostname ? { hostname } : {}),
    ...(action ? { action } : {}),
    ...(cdata ? { cdata } : {}),
  }
}
