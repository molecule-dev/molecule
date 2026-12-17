/**
 * QuickBooks Online accounting provider implementation.
 *
 * @module
 */

import type { AccountingProvider } from '@molecule/api-accounting'

import { listAccounts } from './accounts.js'
import type { QuickBooksCredentials } from './client.js'
import { getContact, upsertContact } from './contacts.js'
import { createInvoice, getInvoice, listInvoices } from './invoices.js'
import type { QuickBooksProviderOptions } from './types.js'
import { isQuickBooksId, isRecord } from './values.js'

/**
 * Validates `createProvider()` options.
 * @param options - The caller's options.
 * @returns The credentials the provider passes to every call.
 * @throws {TypeError} When an option has the wrong type or format.
 */
const credentialsOf = (options: QuickBooksProviderOptions): QuickBooksCredentials => {
  if (!isRecord(options ?? {})) throw new TypeError('createProvider options must be an object')
  const { accessToken, realmId, sandbox }: QuickBooksProviderOptions = options ?? {}
  if (
    accessToken !== undefined &&
    typeof accessToken !== 'function' &&
    (typeof accessToken !== 'string' || accessToken === '')
  ) {
    throw new TypeError(
      'createProvider accessToken must be a non-empty string or a function returning the current token',
    )
  }
  if (realmId !== undefined && !isQuickBooksId(realmId)) {
    throw new TypeError(
      'createProvider realmId must be the numeric QuickBooks company id (realmId) Intuit returns ' +
        'when the company connects your app — not the company name',
    )
  }
  if (sandbox !== undefined && typeof sandbox !== 'boolean') {
    throw new TypeError('createProvider sandbox must be true or false')
  }
  return {
    ...(accessToken === undefined ? {} : { accessToken }),
    ...(realmId === undefined ? {} : { realmId }),
    ...(sandbox === undefined ? {} : { sandbox }),
  }
}

/**
 * Creates a QuickBooks Online accounting provider. Without options, the
 * token, realm id and environment are read on each call
 * (`QUICKBOOKS_ACCESS_TOKEN`, `QUICKBOOKS_REALM_ID`, `QUICKBOOKS_SANDBOX`,
 * `QUICKBOOKS_BASE_URL`), never here.
 *
 * @param options - A token (or token function), realm id and sandbox flag that take precedence over the environment.
 * @returns A provider implementing the `@molecule/api-accounting` interface.
 * @throws {TypeError} When an option has the wrong type or format.
 */
export const createProvider = (options: QuickBooksProviderOptions = {}): AccountingProvider => {
  const credentials = credentialsOf(options)
  return {
    name: 'quickbooks',
    upsertContact: (contact) => upsertContact(contact, credentials),
    getContact: (id) => getContact(id, credentials),
    createInvoice: (input) => createInvoice(input, credentials),
    getInvoice: (id) => getInvoice(id, credentials),
    listInvoices: (listOptions) => listInvoices(listOptions, credentials),
    listAccounts: () => listAccounts(credentials),
  }
}

/**
 * The QuickBooks Online accounting provider, configured from the environment
 * (`QUICKBOOKS_ACCESS_TOKEN`, `QUICKBOOKS_REALM_ID`, read on each call).
 */
export const provider: AccountingProvider = createProvider()
