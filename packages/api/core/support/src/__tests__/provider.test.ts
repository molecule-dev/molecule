/**
 * Tests for the support bond accessors, against the real `@molecule/api-bond` registry.
 *
 * @module
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'

import { get as bondGet, unbond, validateBonds } from '@molecule/api-bond'

import * as support from '../index.js'
import {
  BOND_TYPE,
  closeConversation,
  createConversation,
  getContact,
  getConversation,
  getProvider,
  hasProvider,
  replyToConversation,
  requireProvider,
  setProvider,
  upsertContact,
} from '../provider.js'
import type {
  SupportContact,
  SupportConversation,
  SupportProvider,
  UpsertSupportContactInput,
} from '../types.js'

const contact: SupportContact = {
  id: '5ba682d23d7cf92bef87bfd4',
  externalId: 'user_123',
  email: 'ada@example.com',
  name: 'Ada Lovelace',
  role: 'user',
}

const conversation: SupportConversation = {
  id: '123456789',
  subject: 'Billing question',
  status: 'open',
  contactId: contact.id,
  messages: [
    {
      id: '403918330',
      authorType: 'user',
      authorId: contact.id,
      body: 'Why was I charged twice?',
      createdAt: '2026-12-17T15:00:00.000Z',
    },
  ],
  createdAt: '2026-12-17T15:00:00.000Z',
  updatedAt: '2026-12-17T15:00:00.000Z',
}

const closed: SupportConversation = { ...conversation, status: 'closed' }

const createMockProvider = (overrides: Partial<SupportProvider> = {}): SupportProvider => ({
  name: 'mock',
  upsertContact: vi.fn<SupportProvider['upsertContact']>().mockResolvedValue(contact),
  getContact: vi.fn<SupportProvider['getContact']>().mockResolvedValue(contact),
  createConversation: vi
    .fn<SupportProvider['createConversation']>()
    .mockResolvedValue(conversation),
  getConversation: vi.fn<SupportProvider['getConversation']>().mockResolvedValue(conversation),
  replyToConversation: vi
    .fn<SupportProvider['replyToConversation']>()
    .mockResolvedValue(conversation),
  closeConversation: vi.fn<SupportProvider['closeConversation']>().mockResolvedValue(closed),
  ...overrides,
})

describe('@molecule/api-support provider accessors', () => {
  beforeEach(() => {
    unbond(BOND_TYPE)
  })

  it("registers providers under the 'support' bond type", () => {
    expect(BOND_TYPE).toBe('support')
    const provider = createMockProvider()
    setProvider(provider)
    expect(bondGet(BOND_TYPE)).toBe(provider)
  })

  describe('when no provider is bonded', () => {
    it('hasProvider returns false', () => {
      expect(hasProvider()).toBe(false)
    })

    it('getProvider returns undefined instead of throwing', () => {
      expect(getProvider()).toBeUndefined()
    })

    it('requireProvider throws an error naming the support bond', () => {
      expect(() => requireProvider()).toThrow(/support/)
    })

    it('every convenience function rejects instead of resolving a fake result', async () => {
      await expect(upsertContact({ email: 'ada@example.com' })).rejects.toThrow(/support/)
      await expect(getContact(contact.id)).rejects.toThrow(/support/)
      await expect(createConversation({ contactId: contact.id, body: 'Hi' })).rejects.toThrow(
        /support/,
      )
      await expect(getConversation('123')).rejects.toThrow(/support/)
      await expect(replyToConversation('123', { body: 'Hi', authorType: 'admin' })).rejects.toThrow(
        /support/,
      )
      await expect(closeConversation('123')).rejects.toThrow(/support/)
    })

    it('validateBonds reports the missing support bond at startup', () => {
      expect(() => validateBonds()).toThrow(/Missing required bond providers: .*support/)
    })
  })

  describe('when a provider is bonded', () => {
    it('hasProvider, getProvider and requireProvider return it', () => {
      const provider = createMockProvider()
      setProvider(provider)

      expect(hasProvider()).toBe(true)
      expect(getProvider()).toBe(provider)
      expect(requireProvider()).toBe(provider)
      expect(requireProvider().name).toBe('mock')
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

    it('upsertContact passes the input unchanged and returns the provider result', async () => {
      const provider = createMockProvider()
      setProvider(provider)
      const input: UpsertSupportContactInput = {
        externalId: 'user_123',
        email: 'ada@example.com',
        role: 'lead',
        customAttributes: { plan_tier: 'pro', seats: 3 },
      }

      await expect(upsertContact(input)).resolves.toBe(contact)
      expect(provider.upsertContact).toHaveBeenCalledTimes(1)
      expect(provider.upsertContact).toHaveBeenCalledWith(input)
    })

    it('getContact passes the id and returns the provider result', async () => {
      const provider = createMockProvider()
      setProvider(provider)

      await expect(getContact(contact.id)).resolves.toBe(contact)
      expect(provider.getContact).toHaveBeenCalledWith(contact.id)
    })

    it('getContact resolves null for a missing contact', async () => {
      setProvider(
        createMockProvider({
          getContact: vi.fn<SupportProvider['getContact']>().mockResolvedValue(null),
        }),
      )

      await expect(getContact('000000000000000000000000')).resolves.toBeNull()
    })

    it('createConversation passes the params unchanged and returns the provider result', async () => {
      const provider = createMockProvider()
      setProvider(provider)
      const params = { contactId: contact.id, body: 'Why was I charged twice?', subject: 'Billing' }

      await expect(createConversation(params)).resolves.toBe(conversation)
      expect(provider.createConversation).toHaveBeenCalledWith(params)
    })

    it('getConversation passes the id and returns the provider result', async () => {
      const provider = createMockProvider()
      setProvider(provider)

      await expect(getConversation('123456789')).resolves.toBe(conversation)
      expect(provider.getConversation).toHaveBeenCalledWith('123456789')
    })

    it('getConversation resolves null for a missing conversation', async () => {
      setProvider(
        createMockProvider({
          getConversation: vi.fn<SupportProvider['getConversation']>().mockResolvedValue(null),
        }),
      )

      await expect(getConversation('999')).resolves.toBeNull()
    })

    it('replyToConversation passes the id and params unchanged and returns the provider result', async () => {
      const provider = createMockProvider()
      setProvider(provider)
      const params = {
        body: 'Duplicate charge',
        authorType: 'admin' as const,
        authorId: '991267',
        note: true,
      }

      await expect(replyToConversation('123456789', params)).resolves.toBe(conversation)
      expect(provider.replyToConversation).toHaveBeenCalledWith('123456789', params)
    })

    it('closeConversation passes the id and admin id and returns the provider result', async () => {
      const provider = createMockProvider()
      setProvider(provider)

      await expect(closeConversation('123456789', '991267')).resolves.toBe(closed)
      expect(provider.closeConversation).toHaveBeenCalledWith('123456789', '991267')
    })

    it('closeConversation leaves the admin id undefined for the provider default', async () => {
      const provider = createMockProvider()
      setProvider(provider)

      await closeConversation('123456789')
      expect(provider.closeConversation).toHaveBeenCalledWith('123456789', undefined)
    })

    it('propagates a provider error instead of resolving', async () => {
      const outage = new Error('support tool unreachable')
      setProvider(
        createMockProvider({
          createConversation: vi
            .fn<SupportProvider['createConversation']>()
            .mockRejectedValue(outage),
        }),
      )

      await expect(createConversation({ contactId: contact.id, body: 'Hi' })).rejects.toBe(outage)
    })
  })
})

describe('@molecule/api-support barrel', () => {
  it('exports exactly the documented runtime surface', () => {
    expect(Object.keys(support).sort()).toEqual([
      'BOND_TYPE',
      'closeConversation',
      'createConversation',
      'getContact',
      'getConversation',
      'getProvider',
      'hasProvider',
      'replyToConversation',
      'requireProvider',
      'setProvider',
      'upsertContact',
    ])
  })
})
