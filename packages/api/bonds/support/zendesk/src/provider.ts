/**
 * Zendesk support provider implementation.
 *
 * @module
 */

import type { SupportProvider } from '@molecule/api-support'

import { createDefaultAgentResolver } from './agent.js'
import { getContact, upsertContact } from './contacts.js'
import {
  closeConversation,
  createConversation,
  getConversation,
  replyToConversation,
} from './conversations.js'
import { requireId } from './mapping.js'
import type { ZendeskSupportProviderOptions } from './types.js'

/**
 * Creates a Zendesk support provider. Credentials are read from the
 * environment on each call (`ZENDESK_SUBDOMAIN`, `ZENDESK_EMAIL`,
 * `ZENDESK_API_TOKEN` or `ZENDESK_ACCESS_TOKEN`, `ZENDESK_BASE_URL`), never
 * here.
 *
 * @param options - The default agent for admin replies and closes.
 * @returns A provider implementing the `@molecule/api-support` interface.
 * @throws {TypeError} When `adminId` is not a Zendesk user id.
 */
export const createProvider = (options: ZendeskSupportProviderOptions = {}): SupportProvider => {
  const adminId = options.adminId === undefined ? undefined : requireId(options.adminId, 'adminId')
  const defaultAgentId = createDefaultAgentResolver(adminId)
  return {
    name: 'zendesk',
    upsertContact: (input) => upsertContact(input),
    getContact: (id) => getContact(id),
    createConversation: (params) => createConversation(params),
    getConversation: (id) => getConversation(id),
    replyToConversation: (id, params) => replyToConversation(id, params, adminId),
    closeConversation: (id, admin) => closeConversation(id, admin, defaultAgentId),
  }
}

/**
 * The Zendesk support provider with default options (admin writes act as the
 * user the credentials belong to). Use `createProvider({ adminId })` to act
 * as a specific agent instead.
 */
export const provider: SupportProvider = createProvider()
