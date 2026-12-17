/**
 * Tests for the CRM bond accessors, against the real `@molecule/api-bond` registry.
 *
 * @module
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'

import { get as bondGet, unbond, validateBonds } from '@molecule/api-bond'

import * as crm from '../index.js'
import {
  BOND_TYPE,
  createDeal,
  findContactByEmail,
  getProvider,
  hasProvider,
  requireProvider,
  setProvider,
  updateDeal,
  upsertContact,
} from '../provider.js'
import type { CrmContact, CrmContactInput, CrmDeal, CrmDealInput, CrmProvider } from '../types.js'

const contact: CrmContact = {
  id: '51',
  email: 'ada@example.com',
  firstName: 'Ada',
  lastName: 'Lovelace',
  createdAt: '2026-12-17T15:00:00.000Z',
  updatedAt: '2026-12-17T15:00:00.000Z',
}

const deal: CrmDeal = {
  id: '9001',
  name: 'Pro plan',
  stage: 'appointmentscheduled',
  amount: 1200,
  contactIds: ['51'],
  companyIds: [],
}

const createMockProvider = (overrides: Partial<CrmProvider> = {}): CrmProvider => ({
  upsertContact: vi.fn<CrmProvider['upsertContact']>().mockResolvedValue(contact),
  getContact: vi.fn<CrmProvider['getContact']>().mockResolvedValue(contact),
  findContactByEmail: vi.fn<CrmProvider['findContactByEmail']>().mockResolvedValue(contact),
  deleteContact: vi.fn<CrmProvider['deleteContact']>().mockResolvedValue(undefined),
  listContacts: vi.fn<CrmProvider['listContacts']>().mockResolvedValue({ items: [contact] }),
  createDeal: vi.fn<CrmProvider['createDeal']>().mockResolvedValue(deal),
  updateDeal: vi.fn<CrmProvider['updateDeal']>().mockResolvedValue(deal),
  getDeal: vi.fn<CrmProvider['getDeal']>().mockResolvedValue(deal),
  listDeals: vi.fn<CrmProvider['listDeals']>().mockResolvedValue({ items: [deal] }),
  ...overrides,
})

describe('@molecule/api-crm provider accessors', () => {
  beforeEach(() => {
    unbond(BOND_TYPE)
  })

  it("registers providers under the 'crm' bond type", () => {
    expect(BOND_TYPE).toBe('crm')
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

    it('requireProvider throws an error naming the crm bond', () => {
      expect(() => requireProvider()).toThrow(/crm/)
    })

    it('every convenience function rejects instead of resolving a fake result', async () => {
      await expect(upsertContact({ email: 'ada@example.com' })).rejects.toThrow(/crm/)
      await expect(findContactByEmail('ada@example.com')).rejects.toThrow(/crm/)
      await expect(createDeal({ name: 'Deal', stage: 'closedwon' })).rejects.toThrow(/crm/)
      await expect(updateDeal('9001', { stage: 'closedwon' })).rejects.toThrow(/crm/)
    })

    it('validateBonds reports the missing crm bond at startup', () => {
      expect(() => validateBonds()).toThrow(/Missing required bond providers: .*crm/)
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

    it('upsertContact passes the input unchanged and returns the provider result', async () => {
      const provider = createMockProvider()
      setProvider(provider)
      const input: CrmContactInput = {
        email: 'ada@example.com',
        firstName: 'Ada',
        properties: { plan_tier: 'pro', seats: 3, beta: true, legacy_id: null },
      }

      await expect(upsertContact(input)).resolves.toBe(contact)
      expect(provider.upsertContact).toHaveBeenCalledTimes(1)
      expect(provider.upsertContact).toHaveBeenCalledWith(input)
    })

    it('findContactByEmail passes the email and returns the provider result', async () => {
      const provider = createMockProvider()
      setProvider(provider)

      await expect(findContactByEmail('ada@example.com')).resolves.toBe(contact)
      expect(provider.findContactByEmail).toHaveBeenCalledWith('ada@example.com')
    })

    it('findContactByEmail resolves null for a missing contact', async () => {
      setProvider(
        createMockProvider({
          findContactByEmail: vi.fn<CrmProvider['findContactByEmail']>().mockResolvedValue(null),
        }),
      )

      await expect(findContactByEmail('nobody@example.com')).resolves.toBeNull()
    })

    it('createDeal passes the input unchanged and returns the provider result', async () => {
      const provider = createMockProvider()
      setProvider(provider)
      const input: CrmDealInput = {
        name: 'Pro plan',
        stage: 'appointmentscheduled',
        amount: 1200,
        currency: 'USD',
        contactIds: ['51'],
      }

      await expect(createDeal(input)).resolves.toBe(deal)
      expect(provider.createDeal).toHaveBeenCalledWith(input)
    })

    it('updateDeal passes the id and patch unchanged and returns the provider result', async () => {
      const provider = createMockProvider()
      setProvider(provider)

      await expect(updateDeal('9001', { stage: 'closedwon', contactIds: [] })).resolves.toBe(deal)
      expect(provider.updateDeal).toHaveBeenCalledWith('9001', {
        stage: 'closedwon',
        contactIds: [],
      })
    })

    it('propagates a provider error instead of resolving', async () => {
      const outage = new Error('CRM unreachable')
      setProvider(
        createMockProvider({
          upsertContact: vi.fn<CrmProvider['upsertContact']>().mockRejectedValue(outage),
        }),
      )

      await expect(upsertContact({ email: 'ada@example.com' })).rejects.toBe(outage)
    })

    it('reaches the rest of the interface through requireProvider', async () => {
      const provider = createMockProvider()
      setProvider(provider)

      await expect(requireProvider().listDeals({ stage: 'closedwon' })).resolves.toEqual({
        items: [deal],
      })
      expect(provider.listDeals).toHaveBeenCalledWith({ stage: 'closedwon' })
    })
  })
})

describe('@molecule/api-crm barrel', () => {
  it('exports exactly the documented runtime surface', () => {
    expect(Object.keys(crm).sort()).toEqual([
      'BOND_TYPE',
      'createDeal',
      'findContactByEmail',
      'getProvider',
      'hasProvider',
      'requireProvider',
      'setProvider',
      'updateDeal',
      'upsertContact',
    ])
  })
})
