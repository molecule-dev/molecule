/**
 * Runtime type guards for email verification values.
 *
 * @module
 */

import { EMAIL_VERIFICATION_PURPOSES, type EmailVerificationPurpose } from './types.js'

/**
 * Checks whether a value is a known {@link EmailVerificationPurpose}.
 *
 * @param value - Any value, e.g. a `purpose` read from configuration.
 * @returns `true` if `value` is `'signup'` or `'email_change'`.
 */
export function isEmailVerificationPurpose(value: unknown): value is EmailVerificationPurpose {
  return (EMAIL_VERIFICATION_PURPOSES as readonly unknown[]).includes(value)
}
