/**
 * Loops email-marketing provider implementation.
 *
 * @module
 */

import type { EmailMarketingProvider } from '@molecule/api-email-marketing'

import {
  addTags,
  deleteContact,
  getContact,
  removeTags,
  sendEvent,
  unsubscribeContact,
  upsertContact,
} from './contacts.js'

/**
 * The Loops email-marketing provider. The key is read from the environment
 * on each call (`LOOPS_API_KEY`, `LOOPS_BASE_URL`), never at import time.
 */
export const provider: EmailMarketingProvider = {
  name: 'loops',
  upsertContact,
  getContact,
  unsubscribeContact,
  deleteContact,
  addTags,
  removeTags,
  sendEvent,
}
