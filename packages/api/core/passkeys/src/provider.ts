/**
 * Passkeys bond accessor and convenience functions.
 *
 * Bond packages (e.g. `@molecule/api-passkeys-webauthn`) export a `provider`;
 * the application bonds it with `setProvider()` at startup and runs both
 * ceremonies through `generateRegistrationOptions()` / `verifyRegistration()`
 * and `generateAuthenticationOptions()` / `verifyAuthentication()`.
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
  AuthenticationOptionsParams,
  PasskeyCeremonyOptions,
  PasskeyProvider,
  RegistrationOptionsParams,
  VerifyAuthenticationParams,
  VerifyAuthenticationResult,
  VerifyRegistrationParams,
  VerifyRegistrationResult,
} from './types.js'

/** The bond category passkey providers are registered under. */
export const BOND_TYPE = 'passkeys'
expectBond(BOND_TYPE)

/**
 * Registers a passkey provider as the active singleton. Called once during
 * application startup with a bond package's `provider`.
 *
 * @param provider - The passkey provider implementation to bond.
 */
export const setProvider = (provider: PasskeyProvider): void => {
  bond(BOND_TYPE, provider)
}

/**
 * Retrieves the bonded passkey provider, or `undefined` when none is bonded.
 * Use `requireProvider()` (or the ceremony functions) on paths that must run.
 *
 * @returns The bonded passkey provider, or `undefined`.
 */
export const getProvider = (): PasskeyProvider | undefined => {
  return bondGet<PasskeyProvider>(BOND_TYPE)
}

/**
 * Checks whether a passkey provider is currently bonded.
 *
 * @returns `true` if a passkey provider is bonded.
 */
export const hasProvider = (): boolean => {
  return isBonded(BOND_TYPE)
}

/**
 * Retrieves the bonded passkey provider, throwing if none is bonded.
 *
 * @returns The bonded passkey provider.
 * @throws {Error} If no passkey provider has been bonded.
 */
export const requireProvider = (): PasskeyProvider => {
  return bondRequire<PasskeyProvider>(BOND_TYPE)
}

/**
 * Starts a passkey registration with the bonded provider. Store the returned
 * `challenge` server-side for this user's session and send `options` to the
 * browser unchanged.
 *
 * @param params - The relying party, the user the passkey is for, and the
 *   ids of the passkeys the user already has.
 * @returns The one-time challenge and the browser's creation options (JSON).
 * @throws {Error} If no passkey provider has been bonded, or the parameters
 *   cannot be right (an empty `userId`, an `rpId` that is not a bare domain).
 */
export const generateRegistrationOptions = async (
  params: RegistrationOptionsParams,
): Promise<PasskeyCeremonyOptions> => {
  return requireProvider().generateRegistrationOptions(params)
}

/**
 * Verifies the browser's registration response with the bonded provider.
 * Store `result.credential` for the user only when `result.verified` is
 * `true`; delete the stored challenge either way.
 *
 * @param params - The browser's response plus the expected challenge, origin
 *   and relying-party id, all from server-side state.
 * @returns The verification result and, on success, the credential record.
 * @throws {Error} If no passkey provider has been bonded, or the expected
 *   values cannot be right. A bad browser response resolves
 *   `{ verified: false }` instead.
 */
export const verifyRegistration = async (
  params: VerifyRegistrationParams,
): Promise<VerifyRegistrationResult> => {
  return requireProvider().verifyRegistration(params)
}

/**
 * Starts a passkey sign-in with the bonded provider. Store the returned
 * `challenge` server-side for this pending sign-in and send `options` to the
 * browser unchanged.
 *
 * @param params - The relying-party id and, optionally, the credential ids
 *   of the account the user named.
 * @returns The one-time challenge and the browser's request options (JSON).
 * @throws {Error} If no passkey provider has been bonded, or the parameters
 *   cannot be right.
 */
export const generateAuthenticationOptions = async (
  params: AuthenticationOptionsParams,
): Promise<PasskeyCeremonyOptions> => {
  return requireProvider().generateAuthenticationOptions(params)
}

/**
 * Verifies the browser's sign-in response against the stored credential
 * record with the bonded provider. Sign the user in only when
 * `result.verified` is `true`, and persist `result.newCounter` as the
 * record's `counter`; delete the stored challenge either way.
 *
 * @param params - The browser's response, the stored credential record, and
 *   the expected challenge, origin and relying-party id.
 * @returns The verification result with the new signature counter.
 * @throws {Error} If no passkey provider has been bonded, the expected values
 *   cannot be right, or the stored credential record is unusable. A bad
 *   browser response resolves `{ verified: false }` instead.
 */
export const verifyAuthentication = async (
  params: VerifyAuthenticationParams,
): Promise<VerifyAuthenticationResult> => {
  return requireProvider().verifyAuthentication(params)
}
