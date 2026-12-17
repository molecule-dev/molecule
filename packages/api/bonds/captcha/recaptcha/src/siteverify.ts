/**
 * Google reCAPTCHA HTTP client — a thin `fetch` wrapper around
 * `POST /siteverify`.
 *
 * @module
 */

import { isIP } from 'node:net'

// Side-effect import: registers this bond's secret definitions so the
// runtime registry is populated even when siteverify.js is imported directly
// (not through the package barrel).
import './secrets.js'

import { trackBondFailure } from '@molecule/api-analytics'
import { configNotConfiguredError } from '@molecule/api-secrets'

import type { RecaptchaSiteverifyRequest, RecaptchaSiteverifyResponse } from './types.js'

/** reCAPTCHA's API base URL. Override with `RECAPTCHA_BASE_URL`. */
export const RECAPTCHA_DEFAULT_BASE_URL = 'https://www.google.com/recaptcha/api'

/** How long one siteverify call may take before it is aborted, in milliseconds. */
export const RECAPTCHA_TIMEOUT_MS = 10_000

/**
 * Failure codes that say nothing about the visitor's token: the secret key is
 * missing or wrong. Google answers these with HTTP 200 and `success: false`,
 * so they are told apart from a rejected token here.
 */
const NO_VERDICT_CODES: ReadonlySet<string> = new Set([
  'missing-input-secret',
  'invalid-input-secret',
])

/**
 * reCAPTCHA gave no verdict on the token: a non-2xx response, a network
 * failure or timeout, an unreadable body, a malformed score, or a rejected
 * secret key.
 *
 * `status` is the HTTP status (`undefined` when no response arrived), `code`
 * is reCAPTCHA's first error code when the body carried one (e.g.
 * `invalid-input-secret`), and `body` is the parsed response body.
 * Deliberately NOT tagged with `statusCode` / `errorKey`: the failure
 * describes OUR request to Google (a bad secret key, an outage), not the
 * caller's request to the app, so the API middleware must fall through to
 * its generic 500 rather than echo it.
 */
export class RecaptchaApiError extends Error {
  /** HTTP status of the reCAPTCHA response; `undefined` when none arrived. */
  readonly status: number | undefined
  /** reCAPTCHA's first error code from the body, when present. */
  readonly code: string | undefined
  /** The parsed response body (or the start of a non-JSON one), when a response arrived. */
  readonly body: unknown

  /**
   * Builds the error for a siteverify call that produced no verdict.
   * @param message - What went wrong.
   * @param details - The response status, first error code, body, and underlying cause.
   * @param details.status - HTTP status of the response, if one arrived.
   * @param details.code - reCAPTCHA's first error code, if the body carried one.
   * @param details.body - The parsed response body, if one arrived.
   * @param details.cause - The underlying error (a network failure or timeout).
   */
  constructor(
    message: string,
    details: { status?: number; code?: string; body?: unknown; cause?: unknown } = {},
  ) {
    super(message, details.cause === undefined ? undefined : { cause: details.cause })
    this.name = 'RecaptchaApiError'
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
 * Reads reCAPTCHA's `error-codes` array from a parsed body.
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
 * Whether a body's `score` is usable: absent (a v2 token) or a number from
 * `0` to `1` (a v3 token).
 * @param score - The `score` property of the parsed body.
 * @returns `true` when the score is absent or within `[0, 1]`.
 */
const isValidScore = (score: unknown): score is number | undefined =>
  score === undefined ||
  (typeof score === 'number' && Number.isFinite(score) && score >= 0 && score <= 1)

/**
 * Resolves the API base URL from the environment on each call (late secrets
 * resolution is honored), trimming any trailing slash.
 * @returns The base URL without a trailing slash.
 */
const resolveBaseUrl = (): string =>
  (process.env.RECAPTCHA_BASE_URL || RECAPTCHA_DEFAULT_BASE_URL).replace(/\/+$/, '')

/**
 * Reports a no-verdict failure to bond telemetry and hands the error back to
 * be thrown. Only class-stable facts are reported — never the token or secret.
 * @param name - The failure class (e.g. `RecaptchaHttp500`, `RecaptchaTimeout`).
 * @param error - The error about to be thrown.
 * @returns The same error.
 */
const failure = (name: string, error: RecaptchaApiError): RecaptchaApiError => {
  trackBondFailure({
    bond: 'captcha-recaptcha',
    operation: 'verify',
    error: { name },
    ...(error.code ? { detail: error.code } : {}),
  })
  return error
}

/**
 * Asks reCAPTCHA whether a response token is valid. Works for v2 and v3
 * tokens alike — the key type decides which fields Google reports.
 *
 * The environment is read INSIDE the call — never at import time — so a
 * `RECAPTCHA_SECRET_KEY` / `RECAPTCHA_BASE_URL` resolved into `process.env`
 * after this module is imported is the value used on the next verification.
 * An empty token is answered locally with `missing-input-response` (the code
 * reCAPTCHA itself returns) without a network call. This is the raw verdict:
 * no score threshold or expected action / hostname is applied here.
 *
 * @param request - The token plus the optional client IP.
 * @returns reCAPTCHA's verdict on the token.
 * @throws {Error} A tagged config-missing error when `RECAPTCHA_SECRET_KEY` is not set.
 * @throws {RecaptchaApiError} When reCAPTCHA gave no verdict (non-2xx,
 *   network failure, timeout, unreadable body, a score outside `[0, 1]`, or a
 *   rejected secret key).
 */
export async function siteverify(
  request: RecaptchaSiteverifyRequest,
): Promise<RecaptchaSiteverifyResponse> {
  const secret = process.env.RECAPTCHA_SECRET_KEY
  if (!secret) {
    // Tagged config-missing error → clean 503 + 'config.notConfigured'
    // instead of every visitor failing with reCAPTCHA's missing-input-secret.
    throw configNotConfiguredError('RECAPTCHA_SECRET_KEY', 'CAPTCHA verification')
  }

  if (typeof request.response !== 'string' || request.response.trim() === '') {
    return { success: false, errorCodes: ['missing-input-response'] }
  }

  const form = new URLSearchParams({ secret, response: request.response })
  // `remoteip` is an optional signal; a value that is not an IP address (a
  // proxy's `unknown`, an `ip:port` pair) is left out rather than sent as a
  // misleading one.
  if (request.remoteip && isIP(request.remoteip) !== 0) form.set('remoteip', request.remoteip)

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
      signal: AbortSignal.timeout(RECAPTCHA_TIMEOUT_MS),
    })
    text = await response.text()
  } catch (error) {
    const timedOut = isRecord(error) && error.name === 'TimeoutError'
    throw failure(
      timedOut ? 'RecaptchaTimeout' : 'RecaptchaNetworkError',
      new RecaptchaApiError(
        timedOut
          ? `reCAPTCHA siteverify timed out after ${RECAPTCHA_TIMEOUT_MS} ms`
          : 'reCAPTCHA siteverify request failed before a response arrived',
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
      `RecaptchaHttp${response.status}`,
      new RecaptchaApiError(`reCAPTCHA API error ${response.status}${codeList}`, {
        status: response.status,
        code: errorCodes[0],
        body,
      }),
    )
  }

  if (!isRecord(parsed) || typeof parsed.success !== 'boolean') {
    throw failure(
      'RecaptchaInvalidResponse',
      new RecaptchaApiError('reCAPTCHA siteverify returned a body that is not a verdict', {
        status: response.status,
        body,
      }),
    )
  }

  const noVerdictCode = errorCodes.find((code) => NO_VERDICT_CODES.has(code))
  if (!parsed.success && noVerdictCode) {
    throw failure(
      'RecaptchaNoVerdict',
      new RecaptchaApiError(`reCAPTCHA could not verify the token${codeList}`, {
        status: response.status,
        code: noVerdictCode,
        body,
      }),
    )
  }

  // A score that is present but unusable must never be read as "no score":
  // that would skip the v3 threshold and turn a malformed answer into a pass.
  const score = parsed.score
  if (!isValidScore(score)) {
    throw failure(
      'RecaptchaInvalidResponse',
      new RecaptchaApiError(
        'reCAPTCHA siteverify returned a score that is not a number from 0 to 1',
        {
          status: response.status,
          body,
        },
      ),
    )
  }

  const challengeTs = stringOf(parsed, 'challenge_ts')
  const hostname = stringOf(parsed, 'hostname')
  const apkPackageName = stringOf(parsed, 'apk_package_name')
  const action = stringOf(parsed, 'action')
  return {
    success: parsed.success,
    errorCodes,
    ...(score === undefined ? {} : { score }),
    ...(action ? { action } : {}),
    ...(challengeTs ? { challengeTs } : {}),
    ...(hostname ? { hostname } : {}),
    ...(apkPackageName ? { apkPackageName } : {}),
  }
}
