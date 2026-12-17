/**
 * Google reCAPTCHA provider implementation.
 *
 * @module
 */

import type {
  CaptchaProvider,
  CaptchaVerifyParams,
  CaptchaVerifyResult,
} from '@molecule/api-captcha'

import { RECAPTCHA_MIN_SCORE_PATTERN } from './secrets.js'
import { siteverify } from './siteverify.js'
import type { RecaptchaConfig } from './types.js'

/** Error code reported when the token was issued for a different action than `expectedAction`. */
export const RECAPTCHA_ACTION_MISMATCH = 'action-mismatch'

/** Error code reported when the token was solved on a different hostname than `expectedHostname`. */
export const RECAPTCHA_HOSTNAME_MISMATCH = 'hostname-mismatch'

/** Error code reported when a v3 token scored below the configured minimum score. */
export const RECAPTCHA_SCORE_BELOW_THRESHOLD = 'score-below-threshold'

/** The v3 score threshold used when neither `minScore` nor `RECAPTCHA_MIN_SCORE` is set. */
export const RECAPTCHA_DEFAULT_MIN_SCORE = 0.5

const MIN_SCORE_PATTERN = new RegExp(RECAPTCHA_MIN_SCORE_PATTERN)

/**
 * Builds the tagged error thrown when `RECAPTCHA_MIN_SCORE` is set to
 * something that is not a number from `0` to `1`. Tagged like a missing
 * secret (clean 503 / `config.notConfigured`) because verification cannot
 * run until it is fixed. The value itself is left out of the message: a
 * misplaced secret pasted into this variable must not reach a response.
 * @returns The tagged error.
 */
const invalidMinScoreError = (): Error & { statusCode: number; errorKey: string } =>
  Object.assign(
    new Error(
      'RECAPTCHA_MIN_SCORE is not a number from 0 to 1 — CAPTCHA verification is disabled. ' +
        'Set it to a decimal such as 0.5 (or remove it to use the default 0.5) in api/.env.',
    ),
    { statusCode: 503, errorKey: 'config.notConfigured' },
  )

/**
 * Resolves the v3 score threshold for one verification: the `minScore` the
 * provider was created with, else `RECAPTCHA_MIN_SCORE` (read on each call),
 * else `0.5`.
 * @param configured - The `minScore` passed to `createProvider()`, if any.
 * @returns The threshold, from `0` to `1`.
 * @throws {Error} A tagged config error when `RECAPTCHA_MIN_SCORE` is set but malformed.
 */
const resolveMinScore = (configured: number | undefined): number => {
  if (configured !== undefined) return configured
  const raw = process.env.RECAPTCHA_MIN_SCORE
  if (!raw) return RECAPTCHA_DEFAULT_MIN_SCORE
  if (!MIN_SCORE_PATTERN.test(raw)) throw invalidMinScoreError()
  return Number(raw)
}

/**
 * Returns the public reCAPTCHA site key the browser widget (v2) or
 * `grecaptcha.execute()` (v3) uses. Read from `RECAPTCHA_SITE_KEY` on each
 * call.
 *
 * @returns The site key, or `undefined` when `RECAPTCHA_SITE_KEY` is not set.
 */
export const getSiteKey = (): string | undefined => process.env.RECAPTCHA_SITE_KEY || undefined

/**
 * Creates a reCAPTCHA provider. Use it to fix the v3 score threshold in code;
 * the default `provider` reads `RECAPTCHA_MIN_SCORE` instead.
 *
 * @param config - Optional `minScore` (from `0` to `1`).
 * @returns A provider implementing the standard CAPTCHA interface.
 * @throws {RangeError} If `minScore` is not a number from `0` to `1`.
 */
export function createProvider(config: RecaptchaConfig = {}): CaptchaProvider {
  const { minScore } = config
  if (
    minScore !== undefined &&
    !(typeof minScore === 'number' && Number.isFinite(minScore) && minScore >= 0 && minScore <= 1)
  ) {
    throw new RangeError(`reCAPTCHA minScore must be a number from 0 to 1, got ${String(minScore)}`)
  }

  /**
   * Verifies a reCAPTCHA response token with Google, then applies the score
   * threshold and the caller's `expectedAction` / `expectedHostname` checks
   * to an accepted token. `idempotencyKey` has no reCAPTCHA equivalent and is
   * ignored.
   *
   * @param params - The token plus optional client IP and expected action /
   *   hostname.
   * @returns The verification result; `success` is `true` only when
   *   reCAPTCHA accepted the token, a v3 score met the threshold, and every
   *   expected value matched.
   */
  const verify = async (params: CaptchaVerifyParams): Promise<CaptchaVerifyResult> => {
    // Resolved before the network call so a misconfigured threshold never
    // spends the visitor's single-use token.
    const threshold = resolveMinScore(minScore)
    const verdict = await siteverify({ response: params.token, remoteip: params.remoteIp })

    const reported: Pick<CaptchaVerifyResult, 'score' | 'action' | 'hostname' | 'challengeTs'> = {
      ...(verdict.score === undefined ? {} : { score: verdict.score }),
      ...(verdict.action ? { action: verdict.action } : {}),
      ...(verdict.hostname ? { hostname: verdict.hostname } : {}),
      ...(verdict.challengeTs ? { challengeTs: verdict.challengeTs } : {}),
    }

    if (!verdict.success) {
      return { success: false, ...reported, errorCodes: verdict.errorCodes }
    }

    const failures: string[] = []
    // A token issued without an action (every v2 token) reports none, which
    // equals expecting ''.
    if (params.expectedAction !== undefined && (verdict.action ?? '') !== params.expectedAction) {
      failures.push(RECAPTCHA_ACTION_MISMATCH)
    }
    // No reported hostname (an Android key reports apk_package_name instead)
    // never matches, so an expected hostname fails closed.
    if (
      params.expectedHostname !== undefined &&
      (verdict.hostname === undefined ||
        verdict.hostname.toLowerCase() !== params.expectedHostname.toLowerCase())
    ) {
      failures.push(RECAPTCHA_HOSTNAME_MISMATCH)
    }
    if (verdict.score !== undefined && verdict.score < threshold) {
      failures.push(RECAPTCHA_SCORE_BELOW_THRESHOLD)
    }
    if (failures.length > 0) {
      return { success: false, ...reported, errorCodes: failures }
    }

    return { success: true, ...reported }
  }

  return { name: 'recaptcha', verify, getSiteKey }
}

/**
 * The Google reCAPTCHA CAPTCHA provider implementing the standard interface,
 * with the v3 score threshold read from `RECAPTCHA_MIN_SCORE` (default `0.5`).
 */
export const provider: CaptchaProvider = createProvider()
