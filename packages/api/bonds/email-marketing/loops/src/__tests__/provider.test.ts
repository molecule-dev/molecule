/**
 * Tests for the Loops provider object and its use through the
 * `@molecule/api-email-marketing` core.
 *
 * @module
 */

import { describe, expect, it, vi } from 'vitest'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

import * as core from '@molecule/api-email-marketing'

import { provider } from '../index.js'
import {
  ADA,
  callLines,
  DELETE,
  EVENT,
  FIND,
  found,
  jsonResponse,
  LIST,
  mockFetch,
  none,
  respondWith,
  UPDATE,
  updated,
  useLoopsTestEnv,
} from './helpers.js'

describe('Loops provider', () => {
  useLoopsTestEnv()

  it("is named 'loops' and implements the whole interface, events included", () => {
    expect(provider.name).toBe('loops')
    for (const method of [
      'upsertContact',
      'getContact',
      'unsubscribeContact',
      'deleteContact',
      'addTags',
      'removeTags',
      'sendEvent',
    ] as const) {
      expect(typeof provider[method], method).toBe('function')
    }
  })

  describe('bonded through @molecule/api-email-marketing', () => {
    it('serves the core convenience functions', async () => {
      core.setProvider(provider)
      respondWith(
        updated(),
        found(),
        found(),
        jsonResponse(200, { success: true }),
        found(),
        jsonResponse(200, { success: true, message: 'Contact deleted.' }),
      )

      const contact = await core.upsertContact({ email: ADA, firstName: 'Ada' })
      await core.sendEvent({ email: ADA, eventName: 'trialStarted' })
      await core.deleteContact(ADA)

      expect(contact.email).toBe(ADA)
      expect(callLines()).toEqual([UPDATE, FIND, FIND, EVENT, FIND, DELETE])
    })

    it("surfaces the core's not-found error class and the listId guard", async () => {
      core.setProvider(provider)
      respondWith(none())

      await expect(core.addTags(ADA, ['vip'])).rejects.toBeInstanceOf(
        core.MarketingContactNotFoundError,
      )
      await expect(core.deleteContact(ADA, LIST)).rejects.toBeInstanceOf(TypeError)
      expect(mockFetch).toHaveBeenCalledTimes(1)
    })
  })
})
