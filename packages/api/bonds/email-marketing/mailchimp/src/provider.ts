/**
 * Mailchimp email-marketing provider implementation.
 *
 * @module
 */

import type { EmailMarketingProvider } from '@molecule/api-email-marketing'

import {
  addTags,
  deleteContact,
  getContact,
  type MailchimpContext,
  removeTags,
  sendEvent,
  unsubscribeContact,
  upsertContact,
} from './contacts.js'
import type { MailchimpEmailMarketingOptions } from './types.js'

/**
 * Creates a Mailchimp email-marketing provider. Credentials and the default
 * audience are read from the environment on each call (`MAILCHIMP_API_KEY`,
 * `MAILCHIMP_LIST_ID`, `MAILCHIMP_BASE_URL`), never here.
 *
 * @param options - How `deleteContact()` removes a member.
 * @returns A provider implementing the `@molecule/api-email-marketing` interface.
 * @throws {TypeError} When `deleteMode` is not `'archive'` or `'permanent'`.
 */
export const createProvider = (
  options: MailchimpEmailMarketingOptions = {},
): EmailMarketingProvider => {
  const deleteMode = options.deleteMode ?? 'archive'
  if (deleteMode !== 'archive' && deleteMode !== 'permanent') {
    throw new TypeError("deleteMode must be 'archive' or 'permanent'")
  }
  const context: MailchimpContext = { knownLists: new Set(), deleteMode }
  return {
    name: 'mailchimp',
    upsertContact: (contact, listId) => upsertContact(context, contact, listId),
    getContact: (email, listId) => getContact(context, email, listId),
    unsubscribeContact: (email, listId) => unsubscribeContact(context, email, listId),
    deleteContact: (email, listId) => deleteContact(context, email, listId),
    addTags: (email, tags, listId) => addTags(context, email, tags, listId),
    removeTags: (email, tags, listId) => removeTags(context, email, tags, listId),
    sendEvent: (event) => sendEvent(context, event),
  }
}

/**
 * The Mailchimp provider with default options (`deleteContact()` archives).
 * Use `createProvider({ deleteMode: 'permanent' })` for GDPR erasure.
 */
export const provider: EmailMarketingProvider = createProvider()
