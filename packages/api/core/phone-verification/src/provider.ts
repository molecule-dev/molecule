/**
 * Phone verification bond accessor and convenience functions.
 *
 * Bond packages (e.g. `@molecule/api-phone-verification-sms`) call `setProvider()`
 * during startup. Application routes call `requestPhoneCode()`, `confirmPhoneCode()`,
 * `getPhoneVerificationStatus()`, `revokePendingPhoneCodes()`, and `normalizePhone()`.
 *
 * @module
 */

import { bond, expectBond, isBonded, require as bondRequire } from '@molecule/api-bond'

import type {
  PhoneVerificationConfirmParams,
  PhoneVerificationConfirmResult,
  PhoneVerificationProvider,
  PhoneVerificationRequestParams,
  PhoneVerificationRequestResult,
  PhoneVerificationStatus,
} from './types.js'

const BOND_TYPE = 'phone-verification'
expectBond(BOND_TYPE)

/**
 * Registers a phone verification provider as the active singleton.
 *
 * @param provider - The phone verification provider implementation to bond.
 */
export const setProvider = (provider: PhoneVerificationProvider): void => {
  bond(BOND_TYPE, provider)
}

/**
 * Retrieves the bonded phone verification provider, throwing if none is configured.
 *
 * @returns The bonded phone verification provider.
 * @throws {Error} If no phone verification provider has been bonded.
 */
export const getProvider = (): PhoneVerificationProvider => {
  return bondRequire<PhoneVerificationProvider>(BOND_TYPE)
}

/**
 * Checks whether a phone verification provider is currently bonded.
 *
 * @returns `true` if a phone verification provider is bonded.
 */
export const hasProvider = (): boolean => {
  return isBonded(BOND_TYPE)
}

/**
 * Normalizes and validates a raw phone number using the bonded provider.
 *
 * @param raw - Raw user-supplied phone number.
 * @returns Normalized E.164 phone number.
 */
export const normalizePhone = (raw: string): string => getProvider().normalizePhone(raw)

/**
 * Requests a new verification code for a phone number using the bonded provider.
 *
 * @param params - Request parameters (`subjectId`, `phone`, optional re-auth fields).
 * @returns Dispatched challenge metadata (never the raw OTP code).
 */
export const requestPhoneCode = (
  params: PhoneVerificationRequestParams,
): Promise<PhoneVerificationRequestResult> => getProvider().requestCode(params)

/**
 * Confirms a pending phone verification code using the bonded provider.
 *
 * @param params - Confirmation parameters (`subjectId`, `code`, optional `phone`).
 * @returns Confirmation result with the verified E.164 phone number.
 */
export const confirmPhoneCode = (
  params: PhoneVerificationConfirmParams,
): Promise<PhoneVerificationConfirmResult> => getProvider().confirmCode(params)

/**
 * Retrieves the current phone verification status for a subject using the bonded provider.
 *
 * @param subjectId - Stable server-side identifier for the account or user.
 * @returns Current verification and pending-challenge status.
 */
export const getPhoneVerificationStatus = (subjectId: string): Promise<PhoneVerificationStatus> =>
  getProvider().getStatus(subjectId)

/**
 * Revokes any pending phone verification challenge for a subject using the bonded provider.
 *
 * @param subjectId - Stable server-side identifier for the account or user.
 */
export const revokePendingPhoneCodes = (subjectId: string): Promise<void> =>
  getProvider().revokePending(subjectId)
