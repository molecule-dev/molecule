/**
 * Intercom support provider implementation.
 *
 * @module
 */

import type { SupportProvider } from '@molecule/api-support'

import { createDefaultAdminResolver } from './admin.js'
import { getContact, upsertContact } from './contacts.js'
import {
  closeConversation,
  createConversation,
  getConversation,
  replyToConversation,
} from './conversations.js'
import { requireId } from './mapping.js'
import type { IntercomSupportProviderOptions } from './types.js'

/**
 * Creates an Intercom support provider. Credentials are read from the
 * environment on each call (`INTERCOM_ACCESS_TOKEN`, `INTERCOM_BASE_URL`),
 * never here.
 *
 * @param options - The default admin for admin replies and closes.
 * @returns A provider implementing the `@molecule/api-support` interface.
 * @throws {TypeError} When `adminId` is not an Intercom id.
 */
export const createProvider = (options: IntercomSupportProviderOptions = {}): SupportProvider => {
  const adminId = options.adminId === undefined ? undefined : requireId(options.adminId, 'adminId')
  const defaultAdminId = createDefaultAdminResolver(adminId)
  return {
    name: 'intercom',
    upsertContact: (input) => upsertContact(input),
    getContact: (id) => getContact(id),
    createConversation: (params) => createConversation(params),
    getConversation: (id) => getConversation(id),
    replyToConversation: (id, params) => replyToConversation(id, params, defaultAdminId),
    closeConversation: (id, admin) => closeConversation(id, admin, defaultAdminId),
  }
}

/**
 * The Intercom support provider with default options (admin writes act as
 * the token's admin). Use `createProvider({ adminId })` to act as a specific
 * teammate instead.
 */
export const provider: SupportProvider = createProvider()
