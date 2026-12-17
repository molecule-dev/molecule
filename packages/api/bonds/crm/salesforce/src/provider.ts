/**
 * Salesforce CRM provider implementation.
 *
 * @module
 */

import type { CrmProvider } from '@molecule/api-crm'

import {
  deleteContact,
  findContactByEmail,
  getContact,
  listContacts,
  upsertContact,
} from './contacts.js'
import { createDeal, getDeal, listDeals, updateDeal } from './deals.js'
import { resolveOptions } from './mapping.js'
import type { SalesforceCrmProviderOptions } from './types.js'

/**
 * Creates a Salesforce CRM provider. Credentials are read from the
 * environment on each call (`SALESFORCE_INSTANCE_URL`,
 * `SALESFORCE_ACCESS_TOKEN` or `SALESFORCE_CLIENT_ID` +
 * `SALESFORCE_CLIENT_SECRET`, …), never here.
 *
 * @param options - Fields behind `company` / `lifecycleStage` / `pipeline` / `currency`, and
 *   extra fields to read on every read.
 * @returns A provider implementing the `@molecule/api-crm` interface.
 * @throws {TypeError} When an option is not a field API name (or a list of them).
 */
export const createProvider = (options: SalesforceCrmProviderOptions = {}): CrmProvider => {
  const resolved = resolveOptions(options)
  return {
    upsertContact: (input) => upsertContact(input, resolved),
    getContact: (id) => getContact(id, resolved),
    findContactByEmail: (email) => findContactByEmail(email, resolved),
    deleteContact: (id) => deleteContact(id),
    listContacts: (params) => listContacts(params, resolved),
    createDeal: (input) => createDeal(input, resolved),
    updateDeal: (id, patch) => updateDeal(id, patch, resolved),
    getDeal: (id) => getDeal(id, resolved),
    listDeals: (params) => listDeals(params, resolved),
  }
}

/**
 * The Salesforce CRM provider with default options (standard fields only).
 * Use `createProvider({ fieldMap, contactFields, dealFields })` to map
 * `company`, `lifecycleStage`, `pipeline` and `currency`, or to read custom
 * fields.
 */
export const provider: CrmProvider = createProvider()
