/**
 * Cloudflare Turnstile provider implementation.
 *
 * @module
 */

import type {
  CaptchaProvider,
  CaptchaVerifyParams,
  CaptchaVerifyResult,
} from '@molecule/api-captcha'

import { siteverify } from './siteverify.js'

/** Error code reported when the token was issued for a different action than `expectedAction`. */
export const TURNSTILE_ACTION_MISMATCH = 'action-mismatch'

/** Error code reported when the token was solved on a different hostname than `expectedHostname`. */
export const TURNSTILE_HOSTNAME_MISMATCH = 'hostname-mismatch'

/**
 * Verifies a Turnstile response token with Cloudflare, then applies the
 * caller's `expectedAction` / `expectedHostname` checks to an accepted token.
 *
 * @param params - The token plus optional client IP, expected action /
 *   hostname, and idempotency key.
 * @returns The verification result; `success` is `true` only when Turnstile
 *   accepted the token and every expected value matched.
 */
export const verify = async (params: CaptchaVerifyParams): Promise<CaptchaVerifyResult> => {
  const verdict = await siteverify({
    response: params.token,
    remoteip: params.remoteIp,
    idempotency_key: params.idempotencyKey,
  })

  const reported: Pick<CaptchaVerifyResult, 'action' | 'hostname' | 'challengeTs'> = {
    ...(verdict.action ? { action: verdict.action } : {}),
    ...(verdict.hostname ? { hostname: verdict.hostname } : {}),
    ...(verdict.challengeTs ? { challengeTs: verdict.challengeTs } : {}),
  }

  if (!verdict.success) {
    return { success: false, ...reported, errorCodes: verdict.errorCodes }
  }

  const mismatches: string[] = []
  // A widget rendered without an action reports none, which equals expecting ''.
  if (params.expectedAction !== undefined && (verdict.action ?? '') !== params.expectedAction) {
    mismatches.push(TURNSTILE_ACTION_MISMATCH)
  }
  if (
    params.expectedHostname !== undefined &&
    (verdict.hostname ?? '').toLowerCase() !== params.expectedHostname.toLowerCase()
  ) {
    mismatches.push(TURNSTILE_HOSTNAME_MISMATCH)
  }
  if (mismatches.length > 0) {
    return { success: false, ...reported, errorCodes: mismatches }
  }

  return { success: true, ...reported }
}

/**
 * Returns the public Turnstile site key the browser widget renders with.
 * Read from `TURNSTILE_SITE_KEY` on each call.
 *
 * @returns The site key, or `undefined` when `TURNSTILE_SITE_KEY` is not set.
 */
export const getSiteKey = (): string | undefined => process.env.TURNSTILE_SITE_KEY || undefined

/**
 * The Cloudflare Turnstile CAPTCHA provider implementing the standard interface.
 */
export const provider: CaptchaProvider = {
  name: 'turnstile',
  verify,
  getSiteKey,
}
