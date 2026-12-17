/**
 * Referral bond accessor and convenience functions.
 *
 * Bond packages (e.g. `@molecule/api-referral-database`) export a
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
  AttributeSignupInput,
  CreateReferralCodeInput,
  ReferralAttribution,
  ReferralCode,
  ReferralProvider,
  ReferralReward,
  ReferralStats,
} from './types.js'

/** The bond category referral providers are registered under. */
export const BOND_TYPE = 'referral'
expectBond(BOND_TYPE)

/**
 * Registers a referral provider as the active singleton. Called once during
 * application startup with a bond package's `provider`.
 *
 * @param provider - The referral provider implementation to bond.
 */
export const setProvider = (provider: ReferralProvider): void => {
  bond(BOND_TYPE, provider)
}

/**
 * Retrieves the bonded referral provider, or `undefined` when none is
 * bonded. Use `requireProvider()` (or the convenience functions) on paths
 * that need one.
 *
 * @returns The bonded provider, or `undefined`.
 */
export const getProvider = (): ReferralProvider | undefined => {
  return bondGet<ReferralProvider>(BOND_TYPE)
}

/**
 * Checks whether a referral provider is currently bonded.
 *
 * @returns `true` if a referral provider is bonded.
 */
export const hasProvider = (): boolean => {
  return isBonded(BOND_TYPE)
}

/**
 * Retrieves the bonded referral provider, throwing if none is bonded.
 *
 * @returns The bonded provider.
 * @throws {Error} If no referral provider has been bonded.
 */
export const requireProvider = (): ReferralProvider => {
  try {
    return bondRequire<ReferralProvider>(BOND_TYPE)
  } catch (error) {
    throw new Error(
      "Referral provider not configured. Bond one at startup with setProvider(provider) from a bond such as '@molecule/api-referral-database'.",
      { cause: error },
    )
  }
}

/**
 * Creates a referral code with the bonded provider.
 *
 * @param params - The owner (the signed-in user's id) plus optional custom code, use limit, expiry and metadata.
 * @returns The created code.
 * @throws {ReferralError} `invalid_input` / `invalid_code` (400) or `code_taken` (409).
 * @throws {Error} If no referral provider has been bonded.
 */
export const createReferralCode = async (
  params: CreateReferralCodeInput,
): Promise<ReferralCode> => {
  return requireProvider().createCode(params)
}

/**
 * Reads a code with the bonded provider without using it. Returns inactive,
 * expired and used-up codes too.
 *
 * @param code - The code (any case; surrounding spaces ignored).
 * @returns The code, or `null` when it is unknown or malformed.
 * @throws {Error} If no referral provider has been bonded.
 */
export const getReferralCode = async (code: string): Promise<ReferralCode | null> => {
  return requireProvider().getCode(code)
}

/**
 * Lists the codes a user owns with the bonded provider, newest first.
 *
 * @param userId - The owner's id (the signed-in user's id for "my codes").
 * @returns The user's codes.
 * @throws {ReferralError} `invalid_input` (400) for a missing or empty `userId`.
 * @throws {Error} If no referral provider has been bonded.
 */
export const listReferralCodes = async (userId: string): Promise<ReferralCode[]> => {
  return requireProvider().listCodes(userId)
}

/**
 * Attributes a new user's signup to a code's owner with the bonded provider.
 *
 * @param params - The code the referee used and the referee's id (from the created account).
 * @returns The new `pending` attribution.
 * @throws {ReferralError} `code_not_found` (404); `code_inactive`, `code_expired`,
 *   `code_exhausted` (410); `self_referral` (400); `already_attributed` (409);
 *   `invalid_input` (400).
 * @throws {Error} If no referral provider has been bonded.
 */
export const attributeReferralSignup = async (
  params: AttributeSignupInput,
): Promise<ReferralAttribution> => {
  return requireProvider().attributeSignup(params)
}

/**
 * Reads a referee's attribution with the bonded provider.
 *
 * @param refereeId - The referred user's id.
 * @returns The attribution, or `null` when the user was not referred.
 * @throws {ReferralError} `invalid_input` (400) for a missing or empty `refereeId`.
 * @throws {Error} If no referral provider has been bonded.
 */
export const getReferralAttribution = async (
  refereeId: string,
): Promise<ReferralAttribution | null> => {
  return requireProvider().getAttributionForReferee(refereeId)
}

/**
 * Moves a `pending` referral to `qualified` with the bonded provider.
 *
 * @param attributionId - The attribution's id.
 * @param reward - The reward amount (cents) and currency.
 * @returns The updated attribution.
 * @throws {ReferralError} `attribution_not_found` (404), `invalid_transition` (409)
 *   or `invalid_input` (400).
 * @throws {Error} If no referral provider has been bonded.
 */
export const markReferralQualified = async (
  attributionId: string,
  reward?: ReferralReward,
): Promise<ReferralAttribution> => {
  return requireProvider().markQualified(attributionId, reward)
}

/**
 * Moves a `qualified` referral to `rewarded` with the bonded provider. Pay
 * the referrer only after it resolves.
 *
 * @param attributionId - The attribution's id.
 * @returns The updated attribution.
 * @throws {ReferralError} `attribution_not_found` (404) or `invalid_transition` (409).
 * @throws {Error} If no referral provider has been bonded.
 */
export const markReferralRewarded = async (attributionId: string): Promise<ReferralAttribution> => {
  return requireProvider().markRewarded(attributionId)
}

/**
 * Moves a `pending` or `qualified` referral to `rejected` with the bonded provider.
 *
 * @param attributionId - The attribution's id.
 * @returns The updated attribution.
 * @throws {ReferralError} `attribution_not_found` (404) or `invalid_transition` (409).
 * @throws {Error} If no referral provider has been bonded.
 */
export const markReferralRejected = async (attributionId: string): Promise<ReferralAttribution> => {
  return requireProvider().markRejected(attributionId)
}

/**
 * Reads a referrer's referral counts and rewarded total with the bonded provider.
 *
 * @param userId - The referrer's id.
 * @returns The stats.
 * @throws {ReferralError} `invalid_input` (400) for a missing or empty `userId`.
 * @throws {Error} If no referral provider has been bonded.
 */
export const getReferralStats = async (userId: string): Promise<ReferralStats> => {
  return requireProvider().getStats(userId)
}
