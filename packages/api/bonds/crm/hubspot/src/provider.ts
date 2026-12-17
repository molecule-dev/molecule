/**
 * HubSpot CRM provider implementation.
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
import type { HubSpotCrmProviderOptions } from './types.js'

/**
 * Validates a list of property names.
 * @param names - The caller's list.
 * @param what - The option name, for the message.
 * @returns A copy of the list.
 * @throws {TypeError} When the list is not an array of non-empty strings.
 */
const propertyNames = (names: unknown, what: string): string[] => {
  if (names === undefined) return []
  if (!Array.isArray(names) || names.some((name) => typeof name !== 'string' || name === '')) {
    throw new TypeError(`${what} must be an array of HubSpot internal property names`)
  }
  return [...(names as string[])]
}

/**
 * Creates a HubSpot CRM provider. Credentials are read from the environment
 * on each call (`HUBSPOT_ACCESS_TOKEN`, `HUBSPOT_BASE_URL`), never here.
 *
 * @param options - Custom contact / deal properties to read on every read.
 * @returns A provider implementing the `@molecule/api-crm` interface.
 * @throws {TypeError} When an option is not a list of property names.
 */
export const createProvider = (options: HubSpotCrmProviderOptions = {}): CrmProvider => {
  const contactProperties = propertyNames(options.contactProperties, 'contactProperties')
  const dealProperties = propertyNames(options.dealProperties, 'dealProperties')
  return {
    upsertContact: (input) => upsertContact(input, contactProperties),
    getContact: (id) => getContact(id, contactProperties),
    findContactByEmail: (email) => findContactByEmail(email, contactProperties),
    deleteContact: (id) => deleteContact(id),
    listContacts: (params) => listContacts(params, contactProperties),
    createDeal: (input) => createDeal(input, dealProperties),
    updateDeal: (id, patch) => updateDeal(id, patch, dealProperties),
    getDeal: (id) => getDeal(id, dealProperties),
    listDeals: (params) => listDeals(params, dealProperties),
  }
}

/**
 * The HubSpot CRM provider with default options (typed fields only). Use
 * `createProvider({ contactProperties, dealProperties })` to also read
 * custom properties.
 */
export const provider: CrmProvider = createProvider()
