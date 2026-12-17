/**
 * CAPTCHA bond accessor and convenience functions.
 *
 * Bond packages (e.g. `@molecule/api-captcha-turnstile`,
 * `@molecule/api-captcha-hcaptcha`) export a `provider`; the application
 * bonds it with `setProvider()` at startup and verifies tokens with
 * `verifyCaptcha()`.
 *
 * @module
 */

import {
  bond,
  expectBond,
  get as bondGet,
  isBonded,
  require as bondRequire,
} from '@molecule/api-bond'

import type { CaptchaProvider, CaptchaVerifyParams, CaptchaVerifyResult } from './types.js'

/** The bond category CAPTCHA providers are registered under. */
export const BOND_TYPE = 'captcha'
expectBond(BOND_TYPE)

/**
 * Registers a CAPTCHA provider as the active singleton. Called once during
 * application startup with a bond package's `provider`.
 *
 * @param provider - The CAPTCHA provider implementation to bond.
 */
export const setProvider = (provider: CaptchaProvider): void => {
  bond(BOND_TYPE, provider)
}

/**
 * Retrieves the bonded CAPTCHA provider, or `undefined` when none is bonded.
 * Use `requireProvider()` (or `verifyCaptcha()`) on paths that must verify.
 *
 * @returns The bonded CAPTCHA provider, or `undefined`.
 */
export const getProvider = (): CaptchaProvider | undefined => {
  return bondGet<CaptchaProvider>(BOND_TYPE)
}

/**
 * Checks whether a CAPTCHA provider is currently bonded.
 *
 * @returns `true` if a CAPTCHA provider is bonded.
 */
export const hasProvider = (): boolean => {
  return isBonded(BOND_TYPE)
}

/**
 * Retrieves the bonded CAPTCHA provider, throwing if none is bonded.
 *
 * @returns The bonded CAPTCHA provider.
 * @throws {Error} If no CAPTCHA provider has been bonded.
 */
export const requireProvider = (): CaptchaProvider => {
  return bondRequire<CaptchaProvider>(BOND_TYPE)
}

/**
 * Verifies a CAPTCHA response token with the bonded provider.
 *
 * Resolves `{ success: false, errorCodes }` for a token the provider rejects;
 * rejects (throws) when no provider is bonded or the provider could not give
 * a verdict. Let the request through only when `success` is `true`.
 *
 * @param params - The token to verify plus optional client IP, expected
 *   action / hostname, and idempotency key.
 * @returns The verification result.
 * @throws {Error} If no CAPTCHA provider has been bonded.
 */
export const verifyCaptcha = async (params: CaptchaVerifyParams): Promise<CaptchaVerifyResult> => {
  return requireProvider().verify(params)
}
