/**
 * hCaptcha HTTP client — a thin `fetch` wrapper around `POST /siteverify`.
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

import type { HCaptchaSiteverifyRequest, HCaptchaSiteverifyResponse } from './types.js'

/** hCaptcha's API base URL. Override with `HCAPTCHA_BASE_URL`. */
export const HCAPTCHA_DEFAULT_BASE_URL = 'https://api.hcaptcha.com'

/** How long one siteverify call may take before it is aborted, in milliseconds. */
export const HCAPTCHA_TIMEOUT_MS = 10_000

/**
 * Failure codes that say nothing about the visitor's token: the secret key or
 * its pairing with the site key is wrong. hCaptcha answers these with HTTP
 * 200, so they are told apart from a rejected token here.
 */
const NO_VERDICT_CODES: ReadonlySet<string> = new Set([
  'missing-input-secret',
  'invalid-input-secret',
  'sitekey-secret-mismatch',
])

/**
 * hCaptcha gave no verdict on the token: a non-2xx response, a network
 * failure or timeout, an unreadable body, or a rejected secret key.
 *
 * `status` is the HTTP status (`undefined` when no response arrived), `code`
 * is hCaptcha's error code when the body carried one (e.g.
 * `invalid-input-secret`), and `body` is the parsed response body. Deliberately
 * NOT tagged with `statusCode` / `errorKey`: the failure describes OUR request
 * to hCaptcha, not the caller's request to the app, so the API middleware must
 * fall through to its generic 500 rather than echo it.
 */
export class HCaptchaApiError extends Error {
  /** HTTP status of the hCaptcha response; `undefined` when none arrived. */
  readonly status: number | undefined
  /** hCaptcha's error code from the body, when present. */
  readonly code: string | undefined
  /** The parsed response body (or the start of a non-JSON one), when a response arrived. */
  readonly body: unknown

  /**
   * Builds the error for a siteverify call that produced no verdict.
   * @param message - What went wrong.
   * @param details - The response status, error code, body, and underlying cause.
   * @param details.status - HTTP status of the response, if one arrived.
   * @param details.code - hCaptcha's error code, if the body carried one.
   * @param details.body - The parsed response body, if one arrived.
   * @param details.cause - The underlying error (a network failure or timeout).
   */
  constructor(
    message: string,
    details: { status?: number; code?: string; body?: unknown; cause?: unknown } = {},
  ) {
    super(message, details.cause === undefined ? undefined : { cause: details.cause })
    this.name = 'HCaptchaApiError'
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
 * Reads an array of strings from a parsed body, dropping anything else.
 * @param parsed - The parsed response body.
 * @param key - The property to read.
 * @returns The strings; empty when the property is absent or not an array.
 */
const stringsOf = (parsed: unknown, key: string): string[] => {
  if (!isRecord(parsed)) return []
  const values = parsed[key]
  return Array.isArray(values)
    ? values.filter((value): value is string => typeof value === 'string')
    : []
}

/**
 * Resolves the API base URL from the environment on each call (late secrets
 * resolution is honored), trimming any trailing slash.
 * @returns The base URL without a trailing slash.
 */
const resolveBaseUrl = (): string =>
  (process.env.HCAPTCHA_BASE_URL || HCAPTCHA_DEFAULT_BASE_URL).replace(/\/+$/, '')

/**
 * Reports a no-verdict failure to bond telemetry and hands the error back to
 * be thrown. Only class-stable facts are reported — never the token or secret.
 * @param name - The failure class (e.g. `HCaptchaHttp500`, `HCaptchaTimeout`).
 * @param error - The error about to be thrown.
 * @returns The same error.
 */
const failure = (name: string, error: HCaptchaApiError): HCaptchaApiError => {
  trackBondFailure({
    bond: 'captcha-hcaptcha',
    operation: 'verify',
    error: { name },
    ...(error.code ? { detail: error.code } : {}),
  })
  return error
}

/**
 * Asks hCaptcha whether a response token is valid.
 *
 * The environment is read INSIDE the call — never at import time — so a
 * `HCAPTCHA_SECRET_KEY` / `HCAPTCHA_SITE_KEY` / `HCAPTCHA_BASE_URL` resolved
 * into `process.env` after this module is imported is the value used on the
 * next verification. An empty token is answered locally with
 * `missing-input-response` (the code hCaptcha itself returns) without a
 * network call.
 *
 * @param request - The token plus the optional client IP.
 * @returns hCaptcha's verdict on the token.
 * @throws {Error} A tagged config-missing error when `HCAPTCHA_SECRET_KEY` is not set.
 * @throws {HCaptchaApiError} When hCaptcha gave no verdict (non-2xx, network
 *   failure, timeout, unreadable body, or a rejected secret key).
 */
export async function siteverify(
  request: HCaptchaSiteverifyRequest,
): Promise<HCaptchaSiteverifyResponse> {
  const secret = process.env.HCAPTCHA_SECRET_KEY
  if (!secret) {
    // Tagged config-missing error → clean 503 + 'config.notConfigured'
    // instead of every visitor failing with hCaptcha's missing-input-secret.
    throw configNotConfiguredError('HCAPTCHA_SECRET_KEY', 'CAPTCHA verification')
  }

  if (typeof request.response !== 'string' || request.response.trim() === '') {
    return { success: false, errorCodes: ['missing-input-response'] }
  }

  const form = new URLSearchParams({ secret, response: request.response })
  // hCaptcha fails a VALID token with `invalid-remoteip` when this field is not
  // an IP address (a proxy's `unknown`, an `ip:port` pair), so anything else is
  // left out: the field is optional and a real visitor must not be rejected
  // for the server's own bad input.
  if (request.remoteip && isIP(request.remoteip) !== 0) form.set('remoteip', request.remoteip)
  const siteKey = process.env.HCAPTCHA_SITE_KEY
  if (siteKey) form.set('sitekey', siteKey)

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
      signal: AbortSignal.timeout(HCAPTCHA_TIMEOUT_MS),
    })
    text = await response.text()
  } catch (error) {
    const timedOut = isRecord(error) && error.name === 'TimeoutError'
    throw failure(
      timedOut ? 'HCaptchaTimeout' : 'HCaptchaNetworkError',
      new HCaptchaApiError(
        timedOut
          ? `hCaptcha siteverify timed out after ${HCAPTCHA_TIMEOUT_MS} ms`
          : 'hCaptcha siteverify request failed before a response arrived',
        { cause: error },
      ),
    )
  }

  const parsed = parseJson(text)
  const errorCodes = stringsOf(parsed, 'error-codes')
  const body = parsed ?? (text.slice(0, 500) || undefined)
  const codeList = errorCodes.length > 0 ? ` (${errorCodes.join(', ')})` : ''

  if (!response.ok) {
    throw failure(
      `HCaptchaHttp${response.status}`,
      new HCaptchaApiError(`hCaptcha API error ${response.status}${codeList}`, {
        status: response.status,
        code: errorCodes[0],
        body,
      }),
    )
  }

  if (!isRecord(parsed) || typeof parsed.success !== 'boolean') {
    throw failure(
      'HCaptchaInvalidResponse',
      new HCaptchaApiError('hCaptcha siteverify returned a body that is not a verdict', {
        status: response.status,
        body,
      }),
    )
  }

  const noVerdictCode = errorCodes.find((code) => NO_VERDICT_CODES.has(code))
  if (!parsed.success && noVerdictCode) {
    throw failure(
      'HCaptchaNoVerdict',
      new HCaptchaApiError(`hCaptcha could not verify the token${codeList}`, {
        status: response.status,
        code: noVerdictCode,
        body,
      }),
    )
  }

  const challengeTs = stringOf(parsed, 'challenge_ts')
  const hostname = stringOf(parsed, 'hostname')
  const riskScore = parsed.score
  const scoreReasons = stringsOf(parsed, 'score_reason')
  return {
    success: parsed.success,
    errorCodes,
    ...(challengeTs ? { challengeTs } : {}),
    ...(hostname ? { hostname } : {}),
    ...(typeof riskScore === 'number' && Number.isFinite(riskScore) ? { riskScore } : {}),
    ...(scoreReasons.length > 0 ? { scoreReasons } : {}),
  }
}
