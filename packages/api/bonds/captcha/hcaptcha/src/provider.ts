/**
 * hCaptcha provider implementation.
 *
 * @module
 */

import type {
  CaptchaProvider,
  CaptchaVerifyParams,
  CaptchaVerifyResult,
} from '@molecule/api-captcha'

import { siteverify } from './siteverify.js'

/** Error code reported when the token was solved on a different hostname than `expectedHostname`. */
export const HCAPTCHA_HOSTNAME_MISMATCH = 'hostname-mismatch'

/**
 * Converts hCaptcha's risk score (`0` no risk … `1` confirmed threat) to the
 * core's human-likelihood score (`0` bot … `1` human).
 * @param riskScore - hCaptcha's risk score.
 * @returns The inverted score, clamped to `[0, 1]` and rounded to 4 decimals.
 */
const toHumanScore = (riskScore: number): number =>
  Math.round((1 - Math.min(1, Math.max(0, riskScore))) * 10_000) / 10_000

/**
 * Verifies an hCaptcha response token, then applies the caller's
 * `expectedHostname` check to an accepted token. `expectedAction` and
 * `idempotencyKey` have no hCaptcha equivalent and are ignored.
 *
 * @param params - The token plus optional client IP and expected hostname.
 * @returns The verification result; `success` is `true` only when hCaptcha
 *   accepted the token and the expected hostname matched.
 */
export const verify = async (params: CaptchaVerifyParams): Promise<CaptchaVerifyResult> => {
  const verdict = await siteverify({ response: params.token, remoteip: params.remoteIp })

  const reported: Pick<CaptchaVerifyResult, 'score' | 'hostname' | 'challengeTs'> = {
    ...(verdict.riskScore === undefined ? {} : { score: toHumanScore(verdict.riskScore) }),
    ...(verdict.hostname ? { hostname: verdict.hostname } : {}),
    ...(verdict.challengeTs ? { challengeTs: verdict.challengeTs } : {}),
  }

  if (!verdict.success) {
    return { success: false, ...reported, errorCodes: verdict.errorCodes }
  }

  if (
    params.expectedHostname !== undefined &&
    (verdict.hostname ?? '').toLowerCase() !== params.expectedHostname.toLowerCase()
  ) {
    return { success: false, ...reported, errorCodes: [HCAPTCHA_HOSTNAME_MISMATCH] }
  }

  return { success: true, ...reported }
}

/**
 * Returns the public hCaptcha site key the browser widget renders with. Read
 * from `HCAPTCHA_SITE_KEY` on each call.
 *
 * @returns The site key, or `undefined` when `HCAPTCHA_SITE_KEY` is not set.
 */
export const getSiteKey = (): string | undefined => process.env.HCAPTCHA_SITE_KEY || undefined

/**
 * The hCaptcha CAPTCHA provider implementing the standard interface.
 */
export const provider: CaptchaProvider = {
  name: 'hcaptcha',
  verify,
  getSiteKey,
}
