/**
 * Tests for the Klaviyo provider factory and its use through the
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

import { createProvider, provider } from '../index.js'
import {
  accepted,
  ADA,
  callAt,
  callLines,
  consentJobBody,
  EVENT,
  FIND,
  found,
  IMPORT,
  LIST,
  nobody,
  profile,
  respondWith,
  single,
  SUBSCRIBE,
  UNSUBSCRIBE,
  useKlaviyoTestEnv,
} from './helpers.js'

describe('Klaviyo provider', () => {
  useKlaviyoTestEnv()

  it("is named 'klaviyo' and implements the whole interface, events included", () => {
    expect(provider.name).toBe('klaviyo')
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

  it('reads no environment at creation', () => {
    delete process.env.KLAVIYO_API_KEY
    delete process.env.KLAVIYO_LIST_ID

    expect(() => createProvider()).not.toThrow()
  })

  it.each([
    ['a blank name', ' '],
    ['a non-string', 7],
    ['the email field', 'email'],
    ['a standard attribute', 'external_id'],
    ['the properties field', 'properties'],
  ])('throws a TypeError for a tagsProperty that is %s', (_case, tagsProperty) => {
    expect(() => createProvider({ tagsProperty: tagsProperty as unknown as string })).toThrow(
      'tagsProperty must be the name of a custom profile property',
    )
  })

  it('reads KLAVIYO_LIST_ID on each call, not at creation', async () => {
    const klaviyo = createProvider()
    process.env.KLAVIYO_LIST_ID = LIST
    respondWith(single(201, profile()), accepted())

    await klaviyo.upsertContact({ email: ADA })

    expect(callAt(1).body).toEqual(consentJobBody('create', ADA, LIST))
  })

  describe('bonded through @molecule/api-email-marketing', () => {
    it('serves the core convenience functions', async () => {
      core.setProvider(createProvider())
      respondWith(
        single(201, profile()),
        accepted(),
        found(profile()),
        accepted(),
        found(profile()),
        accepted(),
      )

      const contact = await core.upsertContact({ email: ADA, firstName: 'Ada' })
      await core.unsubscribeContact(ADA)
      await core.sendEvent({ email: ADA, eventName: 'Trial Started' })

      expect(contact.email).toBe(ADA)
      expect(contact.status).toBe('subscribed')
      expect(callLines()).toEqual([IMPORT, SUBSCRIBE, FIND, UNSUBSCRIBE, FIND, EVENT])
    })

    it("surfaces the core's not-found error class", async () => {
      core.setProvider(createProvider())
      respondWith(nobody())

      await expect(core.addTags(ADA, ['vip'])).rejects.toBeInstanceOf(
        core.MarketingContactNotFoundError,
      )
    })
  })
})
