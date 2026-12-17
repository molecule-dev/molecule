/**
 * Xero accounting provider implementation.
 *
 * @module
 */

import type { AccountingProvider } from '@molecule/api-accounting'

import { listAccounts } from './accounts.js'
import type { XeroCredentials } from './client.js'
import { getContact, upsertContact } from './contacts.js'
import { createInvoice, getInvoice, listInvoices } from './invoices.js'
import type { XeroProviderOptions } from './types.js'
import { isGuid, isRecord } from './values.js'

/**
 * Validates `createProvider()` options.
 * @param options - The caller's options.
 * @returns The credentials the provider passes to every call.
 * @throws {TypeError} When an option has the wrong type or format.
 */
const credentialsOf = (options: XeroProviderOptions): XeroCredentials => {
  const { accessToken, tenantId }: XeroProviderOptions = options ?? {}
  if (!isRecord(options ?? {})) throw new TypeError('createProvider options must be an object')
  if (
    accessToken !== undefined &&
    typeof accessToken !== 'function' &&
    (typeof accessToken !== 'string' || accessToken === '')
  ) {
    throw new TypeError(
      'createProvider accessToken must be a non-empty string or a function returning the current token',
    )
  }
  if (tenantId !== undefined && !isGuid(tenantId)) {
    throw new TypeError(
      'createProvider tenantId must be the organisation tenant id — the tenantId GUID that ' +
        'GET https://api.xero.com/connections returns — not the organisation name or short code',
    )
  }
  return {
    ...(accessToken === undefined ? {} : { accessToken }),
    ...(tenantId === undefined ? {} : { tenantId }),
  }
}

/**
 * Creates a Xero accounting provider. Without options, the token and tenant
 * id are read from the environment on each call (`XERO_ACCESS_TOKEN`,
 * `XERO_TENANT_ID`, `XERO_BASE_URL`), never here.
 *
 * @param options - A token (or token function) and tenant id that take precedence over the environment.
 * @returns A provider implementing the `@molecule/api-accounting` interface.
 * @throws {TypeError} When an option has the wrong type or format.
 */
export const createProvider = (options: XeroProviderOptions = {}): AccountingProvider => {
  const credentials = credentialsOf(options)
  return {
    name: 'xero',
    upsertContact: (contact) => upsertContact(contact, credentials),
    getContact: (id) => getContact(id, credentials),
    createInvoice: (input) => createInvoice(input, credentials),
    getInvoice: (id) => getInvoice(id, credentials),
    listInvoices: (listOptions) => listInvoices(listOptions, credentials),
    listAccounts: () => listAccounts(credentials),
  }
}

/**
 * The Xero accounting provider, configured from the environment
 * (`XERO_ACCESS_TOKEN`, `XERO_TENANT_ID`, read on each call).
 */
export const provider: AccountingProvider = createProvider()
