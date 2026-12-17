/**
 * Klaviyo email-marketing provider implementation.
 *
 * @module
 */

import type { EmailMarketingProvider } from '@molecule/api-email-marketing'

import {
  addTags,
  deleteContact,
  getContact,
  isProfileField,
  type KlaviyoContext,
  removeTags,
  sendEvent,
  unsubscribeContact,
  upsertContact,
} from './contacts.js'
import type { KlaviyoEmailMarketingOptions } from './types.js'

/**
 * Creates a Klaviyo email-marketing provider. Credentials, the default list
 * and the API root are read from the environment on each call
 * (`KLAVIYO_API_KEY`, `KLAVIYO_LIST_ID`, `KLAVIYO_BASE_URL`), never here.
 *
 * @param options - Which custom profile property holds the tags.
 * @returns A provider implementing the `@molecule/api-email-marketing` interface.
 * @throws {TypeError} When `tagsProperty` is blank or names a standard profile field.
 */
export const createProvider = (
  options: KlaviyoEmailMarketingOptions = {},
): EmailMarketingProvider => {
  const tagsProperty = options.tagsProperty ?? 'tags'
  if (
    typeof tagsProperty !== 'string' ||
    tagsProperty.trim() === '' ||
    isProfileField(tagsProperty)
  ) {
    throw new TypeError(
      'tagsProperty must be the name of a custom profile property (e.g. "tags"), not a ' +
        'standard Klaviyo profile field',
    )
  }
  const context: KlaviyoContext = { tagsProperty }
  return {
    name: 'klaviyo',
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
 * The Klaviyo provider with default options (tags in the `tags` profile
 * property).
 */
export const provider: EmailMarketingProvider = createProvider()
