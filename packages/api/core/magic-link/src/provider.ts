/**
 * Magic-link bond accessor and convenience functions.
 *
 * Bond packages (e.g. `@molecule/api-magic-link-default`) export a
 * `provider`; the application bonds it with `setProvider()` at startup and
 * calls the convenience functions below, which delegate to it.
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
  MagicLinkIssued,
  MagicLinkIssueParams,
  MagicLinkProvider,
  MagicLinkVerifyResult,
} from './types.js'
import { hideMagicLinkToken, isSafeMagicLinkRedirect } from './validation.js'

/** The bond category magic-link providers are registered under. */
export const BOND_TYPE = 'magic-link'
expectBond(BOND_TYPE)

/**
 * Registers a magic-link provider as the active singleton. Called once during
 * application startup with a bond package's `provider`.
 *
 * @param provider - The magic-link provider implementation to bond.
 */
export const setProvider = (provider: MagicLinkProvider): void => {
  bond(BOND_TYPE, provider)
}

/**
 * Retrieves the bonded magic-link provider, or `undefined` when none is
 * bonded. Use `requireProvider()` (or the convenience functions) on paths
 * that need one.
 *
 * @returns The bonded provider, or `undefined`.
 */
export const getProvider = (): MagicLinkProvider | undefined => {
  return bondGet<MagicLinkProvider>(BOND_TYPE)
}

/**
 * Checks whether a magic-link provider is currently bonded.
 *
 * @returns `true` if a magic-link provider is bonded.
 */
export const hasProvider = (): boolean => {
  return isBonded(BOND_TYPE)
}

/**
 * Retrieves the bonded magic-link provider, throwing if none is bonded.
 *
 * @returns The bonded provider.
 * @throws {Error} If no magic-link provider has been bonded.
 */
export const requireProvider = (): MagicLinkProvider => {
  try {
    return bondRequire<MagicLinkProvider>(BOND_TYPE)
  } catch (error) {
    throw new Error(
      "Magic-link provider not configured. Bond one at startup with setProvider(provider) from a bond such as '@molecule/api-magic-link-default'.",
      { cause: error },
    )
  }
}

/**
 * Issues a single-use sign-in link with the bonded provider. Email
 * `issued.token` inside the link; the returned object hides `token` from
 * `res.json()`, `JSON.stringify` and `console.log`, so answering the request
 * with it can never leak the token.
 *
 * @param params - The address plus optional user id, redirect path, lifetime and metadata.
 * @returns The issued link (`token` is non-enumerable).
 * @throws {MagicLinkError} On invalid input (400).
 * @throws {Error} If no magic-link provider has been bonded.
 */
export const issueMagicLink = async (params: MagicLinkIssueParams): Promise<MagicLinkIssued> => {
  return hideMagicLinkToken(await requireProvider().issue(params))
}

/**
 * Verifies a token and consumes it with the bonded provider. Exactly one call
 * per token ever gets `valid: true`; repeats get `{ valid: false, reason: 'used' }`.
 * A `redirectTo` that is not a safe same-origin path is dropped from the result.
 *
 * @param token - The token from the submitted link.
 * @returns The verify result; check `valid` first.
 * @throws {Error} If no magic-link provider has been bonded.
 */
export const verifyAndConsumeMagicLink = async (token: string): Promise<MagicLinkVerifyResult> => {
  const result = await requireProvider().verifyAndConsume(token)
  if (
    result.valid &&
    result.redirectTo !== undefined &&
    !isSafeMagicLinkRedirect(result.redirectTo)
  ) {
    const { redirectTo: _unsafe, ...safe } = result
    return safe
  }
  return result
}

/**
 * Revokes every unused link issued to an address with the bonded provider
 * (for example after the user signs in another way, or on "that wasn't me").
 *
 * @param email - The address.
 * @returns How many unused links were revoked.
 * @throws {MagicLinkError} `invalid_email` when the address is not a plain address.
 * @throws {Error} If no magic-link provider has been bonded.
 */
export const revokeMagicLinksForEmail = async (email: string): Promise<number> => {
  return requireProvider().revokeForEmail(email)
}

/**
 * Deletes every expired link with the bonded provider. Schedule it (e.g.
 * hourly); stores otherwise keep expired rows.
 *
 * @returns How many links were deleted.
 * @throws {Error} If no magic-link provider has been bonded.
 */
export const pruneExpiredMagicLinks = async (): Promise<number> => {
  return requireProvider().pruneExpired()
}
