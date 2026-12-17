/**
 * CRM bond accessor and convenience functions.
 *
 * Bond packages (e.g. `@molecule/api-crm-hubspot`) export a `provider`; the
 * application bonds it with `setProvider()` at startup and calls the
 * convenience functions (or `requireProvider()` for the rest of the
 * interface).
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

import type { CrmContact, CrmContactInput, CrmDeal, CrmDealInput, CrmProvider } from './types.js'

/** The bond category CRM providers are registered under. */
export const BOND_TYPE = 'crm'
expectBond(BOND_TYPE)

/**
 * Registers a CRM provider as the active singleton. Called once during
 * application startup with a bond package's `provider`.
 *
 * @param provider - The CRM provider implementation to bond.
 */
export const setProvider = (provider: CrmProvider): void => {
  bond(BOND_TYPE, provider)
}

/**
 * Retrieves the bonded CRM provider, or `undefined` when none is bonded.
 * Use `requireProvider()` on paths that must reach the CRM.
 *
 * @returns The bonded CRM provider, or `undefined`.
 */
export const getProvider = (): CrmProvider | undefined => {
  return bondGet<CrmProvider>(BOND_TYPE)
}

/**
 * Checks whether a CRM provider is currently bonded.
 *
 * @returns `true` if a CRM provider is bonded.
 */
export const hasProvider = (): boolean => {
  return isBonded(BOND_TYPE)
}

/**
 * Retrieves the bonded CRM provider, throwing if none is bonded.
 *
 * @returns The bonded CRM provider.
 * @throws {Error} If no CRM provider has been bonded.
 */
export const requireProvider = (): CrmProvider => {
  return bondRequire<CrmProvider>(BOND_TYPE)
}

/**
 * Creates the contact, or updates the existing contact with the same email,
 * through the bonded provider. Writes only the fields present in `input`.
 *
 * @param input - The contact fields to write; `email` is required.
 * @returns The contact as stored in the CRM.
 * @throws {Error} If no CRM provider has been bonded, `input.email` is
 *   missing, or the CRM rejected the write.
 */
export const upsertContact = async (input: CrmContactInput): Promise<CrmContact> => {
  return requireProvider().upsertContact(input)
}

/**
 * Reads a contact by its primary email (case-insensitive) through the bonded
 * provider.
 *
 * @param email - The email address to look up.
 * @returns The contact, or `null` when none has that email.
 * @throws {Error} If no CRM provider has been bonded or the CRM could not answer.
 */
export const findContactByEmail = async (email: string): Promise<CrmContact | null> => {
  return requireProvider().findContactByEmail(email)
}

/**
 * Creates a deal through the bonded provider.
 *
 * @param input - The deal fields, plus the contact / company ids to associate.
 * @returns The created deal.
 * @throws {Error} If no CRM provider has been bonded or the CRM rejected the write.
 */
export const createDeal = async (input: CrmDealInput): Promise<CrmDeal> => {
  return requireProvider().createDeal(input)
}

/**
 * Updates a deal through the bonded provider. `contactIds` / `companyIds`,
 * when present, replace the deal's associations.
 *
 * @param id - The deal's CRM id.
 * @param patch - The fields to change.
 * @returns The deal after the update.
 * @throws {Error} If no CRM provider has been bonded, no deal has that id,
 *   or the CRM rejected the write.
 */
export const updateDeal = async (id: string, patch: Partial<CrmDealInput>): Promise<CrmDeal> => {
  return requireProvider().updateDeal(id, patch)
}
