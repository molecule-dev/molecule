/**
 * Tests for the email-marketing bond accessors, against the real
 * `@molecule/api-bond` registry.
 *
 * @module
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'

import { get as bondGet, unbond, validateBonds } from '@molecule/api-bond'

import * as emailMarketing from '../index.js'
import {
  addTags,
  BOND_TYPE,
  deleteContact,
  getContact,
  getProvider,
  hasProvider,
  removeTags,
  requireProvider,
  sendEvent,
  setProvider,
  unsubscribeContact,
  upsertContact,
} from '../provider.js'
import type { EmailMarketingProvider, MarketingContact, MarketingEvent } from '../types.js'

const contact: MarketingContact = {
  id: '3e3417d7ef77d5932a6734b916515ed5',
  email: 'ada@example.com',
  firstName: 'Ada',
  lastName: 'Lovelace',
  status: 'subscribed',
  tags: ['signup-2026'],
  properties: { PLAN: 'pro' },
}

const event: MarketingEvent = {
  email: 'ada@example.com',
  eventName: 'trial_started',
  properties: { plan: 'pro' },
  idempotencyKey: 'trial-started-42',
}

const createMockProvider = (
  overrides: Partial<EmailMarketingProvider> = {},
): EmailMarketingProvider => ({
  name: 'mock',
  upsertContact: vi.fn<EmailMarketingProvider['upsertContact']>().mockResolvedValue(contact),
  getContact: vi.fn<EmailMarketingProvider['getContact']>().mockResolvedValue(contact),
  unsubscribeContact: vi
    .fn<EmailMarketingProvider['unsubscribeContact']>()
    .mockResolvedValue(undefined),
  deleteContact: vi.fn<EmailMarketingProvider['deleteContact']>().mockResolvedValue(undefined),
  addTags: vi.fn<EmailMarketingProvider['addTags']>().mockResolvedValue(undefined),
  removeTags: vi.fn<EmailMarketingProvider['removeTags']>().mockResolvedValue(undefined),
  sendEvent: vi.fn<NonNullable<EmailMarketingProvider['sendEvent']>>().mockResolvedValue(undefined),
  ...overrides,
})

describe('@molecule/api-email-marketing provider accessors', () => {
  beforeEach(() => {
    unbond(BOND_TYPE)
  })

  it("registers providers under the 'email-marketing' bond type", () => {
    expect(BOND_TYPE).toBe('email-marketing')
    const provider = createMockProvider()
    setProvider(provider)
    expect(bondGet(BOND_TYPE)).toBe(provider)
  })

  it('exports every accessor and convenience function from the package entry', () => {
    for (const name of [
      'BOND_TYPE',
      'setProvider',
      'getProvider',
      'hasProvider',
      'requireProvider',
      'upsertContact',
      'getContact',
      'unsubscribeContact',
      'deleteContact',
      'addTags',
      'removeTags',
      'sendEvent',
      'MarketingContactNotFoundError',
    ]) {
      expect(emailMarketing, name).toHaveProperty(name)
    }
  })

  describe('when no provider is bonded', () => {
    it('hasProvider returns false', () => {
      expect(hasProvider()).toBe(false)
    })

    it('getProvider returns undefined instead of throwing', () => {
      expect(getProvider()).toBeUndefined()
    })

    it('requireProvider throws an error naming the email-marketing bond', () => {
      expect(() => requireProvider()).toThrow(/email-marketing/)
    })

    it('every convenience function rejects instead of resolving a fake result', async () => {
      await expect(upsertContact({ email: 'ada@example.com' })).rejects.toThrow(/email-marketing/)
      await expect(getContact('ada@example.com')).rejects.toThrow(/email-marketing/)
      await expect(unsubscribeContact('ada@example.com')).rejects.toThrow(/email-marketing/)
      await expect(deleteContact('ada@example.com')).rejects.toThrow(/email-marketing/)
      await expect(addTags('ada@example.com', ['vip'])).rejects.toThrow(/email-marketing/)
      await expect(removeTags('ada@example.com', ['vip'])).rejects.toThrow(/email-marketing/)
      await expect(sendEvent(event)).rejects.toThrow(/email-marketing/)
    })

    it('validateBonds reports the missing email-marketing bond at startup', () => {
      expect(() => validateBonds()).toThrow(/Missing required bond providers: .*email-marketing/)
    })
  })

  describe('when a provider is bonded', () => {
    it('hasProvider, getProvider and requireProvider return it', () => {
      const provider = createMockProvider()
      setProvider(provider)

      expect(hasProvider()).toBe(true)
      expect(getProvider()).toBe(provider)
      expect(requireProvider()).toBe(provider)
    })

    it('satisfies validateBonds', () => {
      setProvider(createMockProvider())
      expect(() => validateBonds()).not.toThrow()
    })

    it('replaces the previous provider when bonded again', () => {
      const first = createMockProvider()
      const second = createMockProvider()
      setProvider(first)
      setProvider(second)

      expect(requireProvider()).toBe(second)
    })

    it('upsertContact passes the contact and list and returns the provider result', async () => {
      const provider = createMockProvider()
      setProvider(provider)
      const input: MarketingContact = {
        email: 'ada@example.com',
        firstName: 'Ada',
        tags: ['beta'],
        properties: { PLAN: 'pro', SEATS: 3 },
      }

      await expect(upsertContact(input, 'a1b2c3d4e5')).resolves.toBe(contact)
      expect(provider.upsertContact).toHaveBeenCalledTimes(1)
      expect(provider.upsertContact).toHaveBeenCalledWith(input, 'a1b2c3d4e5')
    })

    it('upsertContact leaves the list to the bond default when omitted', async () => {
      const provider = createMockProvider()
      setProvider(provider)

      await upsertContact({ email: 'ada@example.com' })

      expect(provider.upsertContact).toHaveBeenCalledWith({ email: 'ada@example.com' }, undefined)
    })

    it('getContact passes the email and list and returns the provider result', async () => {
      const provider = createMockProvider()
      setProvider(provider)

      await expect(getContact('ada@example.com', 'list-2')).resolves.toBe(contact)
      expect(provider.getContact).toHaveBeenCalledWith('ada@example.com', 'list-2')
    })

    it('getContact resolves null for a missing contact', async () => {
      setProvider(
        createMockProvider({
          getContact: vi.fn<EmailMarketingProvider['getContact']>().mockResolvedValue(null),
        }),
      )

      await expect(getContact('nobody@example.com')).resolves.toBeNull()
    })

    it('unsubscribeContact and deleteContact forward the email and list', async () => {
      const provider = createMockProvider()
      setProvider(provider)

      await expect(unsubscribeContact('ada@example.com', 'list-2')).resolves.toBeUndefined()
      await expect(deleteContact('ada@example.com')).resolves.toBeUndefined()

      expect(provider.unsubscribeContact).toHaveBeenCalledWith('ada@example.com', 'list-2')
      expect(provider.deleteContact).toHaveBeenCalledWith('ada@example.com', undefined)
    })

    it('addTags and removeTags forward the email, tags and list', async () => {
      const provider = createMockProvider()
      setProvider(provider)

      await addTags('ada@example.com', ['vip', 'beta'], 'list-2')
      await removeTags('ada@example.com', ['beta'])

      expect(provider.addTags).toHaveBeenCalledWith('ada@example.com', ['vip', 'beta'], 'list-2')
      expect(provider.removeTags).toHaveBeenCalledWith('ada@example.com', ['beta'], undefined)
    })

    it('passes provider failures through unchanged', async () => {
      const failure = new emailMarketing.MarketingContactNotFoundError('addTags')
      setProvider(
        createMockProvider({
          addTags: vi.fn<EmailMarketingProvider['addTags']>().mockRejectedValue(failure),
        }),
      )

      await expect(addTags('nobody@example.com', ['vip'])).rejects.toBe(failure)
    })

    it('sendEvent forwards the event to the provider with the provider as `this`', async () => {
      const provider = createMockProvider()
      setProvider(provider)

      await expect(sendEvent(event)).resolves.toBeUndefined()

      expect(provider.sendEvent).toHaveBeenCalledWith(event)
      expect(vi.mocked(provider.sendEvent)?.mock.contexts[0]).toBe(provider)
    })

    it('sendEvent rejects with a message naming the provider when it has no events', async () => {
      const provider = createMockProvider()
      delete provider.sendEvent
      setProvider(provider)

      await expect(sendEvent(event)).rejects.toThrow(
        /provider 'mock' does not support events.*requireProvider\(\)\.sendEvent/,
      )
    })
  })
})
