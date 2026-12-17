/**
 * Accounting bond accessor and convenience functions.
 *
 * Bond packages (e.g. `@molecule/api-accounting-xero`) export a `provider`;
 * the application bonds it with `setProvider()` at startup and calls the
 * convenience functions (or `requireProvider()` for the provider itself).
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
  AccountingAccount,
  AccountingContact,
  AccountingContactInput,
  AccountingInvoice,
  AccountingInvoiceInput,
  AccountingListInvoicesOptions,
  AccountingProvider,
} from './types.js'

/** The bond category accounting providers are registered under. */
export const BOND_TYPE = 'accounting'
expectBond(BOND_TYPE)

/**
 * Registers an accounting provider as the active singleton. Called once
 * during application startup with a bond package's `provider`.
 *
 * @param provider - The accounting provider implementation to bond.
 */
export const setProvider = (provider: AccountingProvider): void => {
  bond(BOND_TYPE, provider)
}

/**
 * Retrieves the bonded accounting provider, or `undefined` when none is
 * bonded. Use `requireProvider()` on paths that must reach the provider.
 *
 * @returns The bonded accounting provider, or `undefined`.
 */
export const getProvider = (): AccountingProvider | undefined => {
  return bondGet<AccountingProvider>(BOND_TYPE)
}

/**
 * Checks whether an accounting provider is currently bonded.
 *
 * @returns `true` if an accounting provider is bonded.
 */
export const hasProvider = (): boolean => {
  return isBonded(BOND_TYPE)
}

/**
 * Retrieves the bonded accounting provider, throwing if none is bonded.
 *
 * @returns The bonded accounting provider.
 * @throws {Error} If no accounting provider has been bonded.
 */
export const requireProvider = (): AccountingProvider => {
  return bondRequire<AccountingProvider>(BOND_TYPE)
}

/**
 * Updates the contact with `contact.id`, or — without an id — updates the
 * contact matching the provider's natural key (Xero: the name) or creates
 * one, through the bonded provider. Writes only the fields present.
 *
 * @param contact - The contact fields to write; `name` is required.
 * @returns The contact as stored in the accounting system.
 * @throws {Error} If no accounting provider has been bonded, the input is
 *   invalid, or the accounting system rejected the write.
 */
export const upsertContact = async (
  contact: AccountingContactInput,
): Promise<AccountingContact> => {
  return requireProvider().upsertContact(contact)
}

/**
 * Reads a contact by its id through the bonded provider.
 *
 * @param id - The contact's id (`AccountingContact.id`).
 * @returns The contact, or `null` when no contact has that id.
 * @throws {Error} If no accounting provider has been bonded or the provider
 *   could not answer.
 */
export const getContact = async (id: string): Promise<AccountingContact | null> => {
  return requireProvider().getContact(id)
}

/**
 * Creates an invoice (or bill) through the bonded provider — a draft unless
 * `status: 'authorised'`.
 *
 * @param input - The invoice type, contact id, lines and optional details.
 * @returns The created invoice, with the provider's totals.
 * @throws {Error} If no accounting provider has been bonded, the input is
 *   invalid, or the accounting system rejected the invoice.
 */
export const createInvoice = async (input: AccountingInvoiceInput): Promise<AccountingInvoice> => {
  return requireProvider().createInvoice(input)
}

/**
 * Reads an invoice by its id, with its line items, through the bonded
 * provider.
 *
 * @param id - The invoice's id (`AccountingInvoice.id`).
 * @returns The invoice, or `null` when no invoice has that id.
 * @throws {Error} If no accounting provider has been bonded or the provider
 *   could not answer.
 */
export const getInvoice = async (id: string): Promise<AccountingInvoice | null> => {
  return requireProvider().getInvoice(id)
}

/**
 * Lists invoices one page at a time through the bonded provider.
 *
 * @param options - Optional status / contact filters and the 1-based page.
 * @returns The invoices on that page; an empty array past the last page.
 * @throws {Error} If no accounting provider has been bonded, an option is
 *   invalid, or the provider could not answer.
 */
export const listInvoices = async (
  options?: AccountingListInvoicesOptions,
): Promise<AccountingInvoice[]> => {
  return requireProvider().listInvoices(options)
}

/**
 * Lists the organisation's chart of accounts through the bonded provider.
 *
 * @returns Every account, with the `code` line items post to.
 * @throws {Error} If no accounting provider has been bonded or the provider
 *   could not answer.
 */
export const listAccounts = async (): Promise<AccountingAccount[]> => {
  return requireProvider().listAccounts()
}
