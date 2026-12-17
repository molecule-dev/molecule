/**
 * Tests for the accounting bond accessors, against the real `@molecule/api-bond` registry.
 *
 * @module
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'

import { get as bondGet, unbond, validateBonds } from '@molecule/api-bond'

import * as accounting from '../index.js'
import {
  BOND_TYPE,
  createInvoice,
  getContact,
  getInvoice,
  getProvider,
  hasProvider,
  listAccounts,
  listInvoices,
  requireProvider,
  setProvider,
  upsertContact,
} from '../provider.js'
import type {
  AccountingAccount,
  AccountingContact,
  AccountingContactInput,
  AccountingInvoice,
  AccountingInvoiceInput,
  AccountingProvider,
} from '../types.js'

const contact: AccountingContact = {
  id: 'a3675fc4-f8dd-4f03-ba5b-f1870566bcd7',
  name: 'Ada Lovelace Ltd',
  email: 'billing@ada.example',
  isCustomer: true,
  isSupplier: false,
}

const invoice: AccountingInvoice = {
  id: 'd4956132-ed94-4dd7-9eaa-aa22dfdf06f2',
  invoiceNumber: 'INV-0001',
  type: 'receivable',
  status: 'authorised',
  contactId: contact.id,
  contactName: contact.name,
  currencyCode: 'USD',
  issueDate: '2026-12-17',
  dueDate: '2026-12-31',
  subtotal: 49.95,
  totalTax: 0,
  total: 49.95,
  amountDue: 49.95,
  lineItems: [{ description: 'Pro plan', quantity: 1, unitAmount: 49.95, accountCode: '200' }],
}

const account: AccountingAccount = {
  id: 'ebd06280-af70-4bed-97c6-7451a454ad85',
  code: '200',
  name: 'Sales',
  type: 'REVENUE',
  status: 'ACTIVE',
}

const createMockProvider = (overrides: Partial<AccountingProvider> = {}): AccountingProvider => ({
  name: 'mock',
  upsertContact: vi.fn<AccountingProvider['upsertContact']>().mockResolvedValue(contact),
  getContact: vi.fn<AccountingProvider['getContact']>().mockResolvedValue(contact),
  createInvoice: vi.fn<AccountingProvider['createInvoice']>().mockResolvedValue(invoice),
  getInvoice: vi.fn<AccountingProvider['getInvoice']>().mockResolvedValue(invoice),
  listInvoices: vi.fn<AccountingProvider['listInvoices']>().mockResolvedValue([invoice]),
  listAccounts: vi.fn<AccountingProvider['listAccounts']>().mockResolvedValue([account]),
  ...overrides,
})

describe('@molecule/api-accounting provider accessors', () => {
  beforeEach(() => {
    unbond(BOND_TYPE)
  })

  it("registers providers under the 'accounting' bond type", () => {
    expect(BOND_TYPE).toBe('accounting')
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

    it('requireProvider throws an error naming the accounting bond', () => {
      expect(() => requireProvider()).toThrow(/accounting/)
    })

    it('every convenience function rejects instead of resolving a fake result', async () => {
      await expect(upsertContact({ name: 'Ada' })).rejects.toThrow(/accounting/)
      await expect(getContact(contact.id)).rejects.toThrow(/accounting/)
      await expect(
        createInvoice({ type: 'receivable', contactId: contact.id, lineItems: [] }),
      ).rejects.toThrow(/accounting/)
      await expect(getInvoice(invoice.id)).rejects.toThrow(/accounting/)
      await expect(listInvoices()).rejects.toThrow(/accounting/)
      await expect(listAccounts()).rejects.toThrow(/accounting/)
    })

    it('validateBonds reports the missing accounting bond at startup', () => {
      expect(() => validateBonds()).toThrow(/Missing required bond providers: .*accounting/)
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
      const input: AccountingContactInput = {
        id: contact.id,
        name: 'Ada Lovelace Ltd',
        email: 'billing@ada.example',
        taxNumber: 'GB123456789',
      }

      await expect(upsertContact(input)).resolves.toBe(contact)
      expect(provider.upsertContact).toHaveBeenCalledTimes(1)
      expect(provider.upsertContact).toHaveBeenCalledWith(input)
    })

    it('getContact passes the id and resolves null for a missing contact', async () => {
      const provider = createMockProvider({
        getContact: vi.fn<AccountingProvider['getContact']>().mockResolvedValue(null),
      })
      setProvider(provider)

      await expect(getContact(contact.id)).resolves.toBeNull()
      expect(provider.getContact).toHaveBeenCalledWith(contact.id)
    })

    it('createInvoice passes the input unchanged and returns the provider result', async () => {
      const provider = createMockProvider()
      setProvider(provider)
      const input: AccountingInvoiceInput = {
        type: 'payable',
        contactId: contact.id,
        lineItems: [{ description: 'Hosting', quantity: 2, unitAmount: 10.5, taxType: 'INPUT2' }],
        dueDate: '2026-12-31',
        currencyCode: 'GBP',
        reference: 'BILL-7',
        status: 'authorised',
      }

      await expect(createInvoice(input)).resolves.toBe(invoice)
      expect(provider.createInvoice).toHaveBeenCalledWith(input)
    })

    it('getInvoice passes the id and returns the provider result', async () => {
      const provider = createMockProvider()
      setProvider(provider)

      await expect(getInvoice(invoice.id)).resolves.toBe(invoice)
      expect(provider.getInvoice).toHaveBeenCalledWith(invoice.id)
    })

    it('listInvoices passes the options unchanged, including none', async () => {
      const provider = createMockProvider()
      setProvider(provider)

      await expect(
        listInvoices({ status: 'authorised', contactId: contact.id, page: 2 }),
      ).resolves.toEqual([invoice])
      await listInvoices()
      expect(provider.listInvoices).toHaveBeenNthCalledWith(1, {
        status: 'authorised',
        contactId: contact.id,
        page: 2,
      })
      expect(provider.listInvoices).toHaveBeenNthCalledWith(2, undefined)
    })

    it('listAccounts returns the provider result', async () => {
      const provider = createMockProvider()
      setProvider(provider)

      await expect(listAccounts()).resolves.toEqual([account])
      expect(provider.listAccounts).toHaveBeenCalledTimes(1)
    })

    it('propagates a provider error instead of resolving', async () => {
      const outage = new Error('Accounting system unreachable')
      setProvider(
        createMockProvider({
          createInvoice: vi.fn<AccountingProvider['createInvoice']>().mockRejectedValue(outage),
        }),
      )

      await expect(
        createInvoice({ type: 'receivable', contactId: contact.id, lineItems: [] }),
      ).rejects.toBe(outage)
    })
  })
})

describe('@molecule/api-accounting barrel', () => {
  it('exports exactly the documented runtime surface', () => {
    expect(Object.keys(accounting).sort()).toEqual([
      'BOND_TYPE',
      'createInvoice',
      'getContact',
      'getInvoice',
      'getProvider',
      'hasProvider',
      'listAccounts',
      'listInvoices',
      'requireProvider',
      'setProvider',
      'upsertContact',
    ])
  })
})
