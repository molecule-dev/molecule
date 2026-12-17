/**
 * SMS-backed phone verification provider for molecule.dev.
 *
 * Implements `@molecule/api-phone-verification` on top of any bonded `@molecule/api-sms`
 * transport (Twilio, AWS SNS, Vonage, etc.), with zero third-party runtime dependencies.
 *
 * @example
 * ```ts
 * import { setProvider } from '@molecule/api-phone-verification'
 * import {
 *   createDatabasePhoneVerificationStore,
 *   createProvider,
 * } from '@molecule/api-phone-verification-sms'
 *
 * setProvider(
 *   createProvider({
 *     store: createDatabasePhoneVerificationStore(),
 *     hashSecret: process.env.PHONE_VERIFICATION_SECRET,
 *     checkPhoneInUse: async (phone, subjectId) => {
 *       // return true if another user already verified `phone`
 *       return false
 *     },
 *     verifyReauth: async ({ subjectId, currentPassword, twoFactorCode }) => {
 *       // verify current password / 2FA before replacing an existing verified number
 *       return Boolean(currentPassword)
 *     },
 *     onVerified: async ({ subjectId, phone, verifiedAt }) => {
 *       // persist phone + phone_verified_at on your users table
 *     },
 *   }),
 * )
 * ```
 *
 * @module
 */

export * from './browser-guard.js'
export * from './normalize.js'
export * from './provider.js'
export * from './stores.js'
export * from './types.js'
