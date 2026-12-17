/**
 * Email verification bond accessor and convenience functions.
 *
 * Bond packages (e.g. `@molecule/api-email-verification-default`) export a
 * `provider`; the application bonds it with `setProvider()` at startup and
 * calls `issueEmailVerification()`, `verifyEmail()`,
 * `revokeEmailVerifications()` and `pruneExpiredEmailVerifications()`.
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

import type {
  EmailVerificationProvider,
  EmailVerificationPurpose,
  IssuedVerification,
  IssueVerificationParams,
  VerifyEmailResult,
} from './types.js'

/** The bond category email verification providers are registered under. */
export const BOND_TYPE = 'email-verification'
expectBond(BOND_TYPE)

/**
 * Registers an email verification provider as the active singleton. Called
 * once during application startup with a bond package's `provider`.
 *
 * @param provider - The email verification provider implementation to bond.
 */
export const setProvider = (provider: EmailVerificationProvider): void => {
  bond(BOND_TYPE, provider)
}

/**
 * Retrieves the bonded email verification provider, or `undefined` when none
 * is bonded. Use `requireProvider()` (or the convenience functions) on paths
 * that must run.
 *
 * @returns The bonded email verification provider, or `undefined`.
 */
export const getProvider = (): EmailVerificationProvider | undefined => {
  return bondGet<EmailVerificationProvider>(BOND_TYPE)
}

/**
 * Checks whether an email verification provider is currently bonded.
 *
 * @returns `true` if an email verification provider is bonded.
 */
export const hasProvider = (): boolean => {
  return isBonded(BOND_TYPE)
}

/**
 * Retrieves the bonded email verification provider, throwing if none is bonded.
 *
 * @returns The bonded email verification provider.
 * @throws {Error} If no email verification provider has been bonded.
 */
export const requireProvider = (): EmailVerificationProvider => {
  return bondRequire<EmailVerificationProvider>(BOND_TYPE)
}

/**
 * Issues a single-use verification token with the bonded provider, superseding
 * the user's earlier unused tokens of the same purpose. Email `token` to
 * `email` inside a link and never return it in an API response.
 *
 * @param params - The user, the address, the purpose (default `'signup'`) and an optional TTL.
 * @returns The issued token and its metadata.
 * @throws {Error} If no email verification provider has been bonded.
 */
export const issueEmailVerification = async (
  params: IssueVerificationParams,
): Promise<IssuedVerification> => requireProvider().issue(params)

/**
 * Checks a token with the bonded provider and atomically consumes it when it
 * is valid. On `valid: true`, compare `result.email` with the address you
 * expect before marking anything verified.
 *
 * @param token - The raw token from the verification link.
 * @returns The verified user, address and purpose, or why the token was rejected.
 * @throws {Error} If no email verification provider has been bonded.
 */
export const verifyEmail = async (token: string): Promise<VerifyEmailResult> =>
  requireProvider().verify(token)

/**
 * Revokes a user's verification tokens with the bonded provider.
 *
 * @param userId - The user whose tokens to revoke.
 * @param purpose - Only revoke tokens of this purpose; all purposes when omitted.
 * @returns How many still-redeemable tokens were revoked.
 * @throws {Error} If no email verification provider has been bonded.
 */
export const revokeEmailVerifications = async (
  userId: string,
  purpose?: EmailVerificationPurpose,
): Promise<number> => requireProvider().revokeForUser(userId, purpose)

/**
 * Deletes every expired token with the bonded provider. Schedule it (e.g.
 * hourly) so the store does not grow without bound.
 *
 * @returns How many tokens were deleted.
 * @throws {Error} If no email verification provider has been bonded.
 */
export const pruneExpiredEmailVerifications = async (): Promise<number> =>
  requireProvider().pruneExpired()
