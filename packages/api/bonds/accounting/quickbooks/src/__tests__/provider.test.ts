/**
 * Tests for the QuickBooks provider wiring: options, bonding through
 * `@molecule/api-accounting`, secrets registration and the public barrel.
 *
 * @module
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

import {
  BOND_TYPE,
  createInvoice,
  getContact,
  getInvoice,
  listAccounts,
  listInvoices,
  requireProvider,
  setProvider,
  upsertContact,
} from '@molecule/api-accounting'
import { unbond } from '@molecule/api-bond'
import { getSecretDefinition } from '@molecule/api-secrets'

import * as quickbooks from '../index.js'
import { accountingQuickBooksSecretDefinitions, createProvider, provider } from '../index.js'
import {
  callAt,
  callLines,
  entityResponse,
  mockFetch,
  qbAccount,
  qbCustomer,
  qbInvoice,
  qbItem,
  queryResponse,
  REALM_ID,
  respondWith,
  useQuickBooksTestEnv,
} from './helpers.js'

const OTHER_REALM = '4620816365214729'

describe('@molecule/api-accounting-quickbooks provider', () => {
  useQuickBooksTestEnv()

  beforeEach(() => {
    unbond(BOND_TYPE)
  })

  it("is named 'quickbooks' and implements every AccountingProvider method", () => {
    expect(provider.name).toBe('quickbooks')
    for (const method of [
      'upsertContact',
      'getContact',
      'createInvoice',
      'getInvoice',
      'listInvoices',
      'listAccounts',
    ] as const) {
      expect(typeof provider[method]).toBe('function')
    }
  })

  it('serves every core convenience function once bonded', async () => {
    setProvider(provider)
    respondWith(
      queryResponse('Customer', []),
      entityResponse('Customer', qbCustomer('58', 'Ada Lovelace Ltd')),
      entityResponse('Customer', qbCustomer('58', 'Ada Lovelace Ltd')),
      queryResponse('Account', [qbAccount('79', 'Services', 'Income')]),
      queryResponse('Item', [qbItem('1', 'Service', '79')]),
      entityResponse('Invoice', qbInvoice()),
      entityResponse('Invoice', qbInvoice()),
      queryResponse('Invoice', [qbInvoice()]),
    )

    const contact = await upsertContact({ name: 'Ada Lovelace Ltd' })
    expect(contact).toMatchObject({ id: 'customer:58' })
    await expect(getContact(contact.id)).resolves.toMatchObject({ name: 'Ada Lovelace Ltd' })
    const accounts = await listAccounts()
    const sales = accounts.find((a) => a.type === 'Income' && a.status === 'ACTIVE')
    const invoice = await createInvoice({
      type: 'receivable',
      contactId: contact.id,
      lineItems: [
        { description: 'Pro plan', quantity: 1, unitAmount: 49.95, accountCode: sales?.code },
      ],
      status: 'authorised',
    })
    expect(invoice).toMatchObject({ id: 'invoice:129' })
    await expect(getInvoice(invoice.id)).resolves.toMatchObject({ status: 'authorised' })
    await expect(listInvoices({ contactId: contact.id })).resolves.toHaveLength(1)

    expect(callLines()).toEqual([
      "GET /query select * from Customer where DisplayName = 'Ada Lovelace Ltd'",
      'POST /customer',
      'GET /customer/58',
      'GET /query select * from Account where Active IN (true, false) STARTPOSITION 1 MAXRESULTS 1000',
      'GET /query select * from Item where Active = true STARTPOSITION 1 MAXRESULTS 1000',
      'POST /invoice',
      'GET /invoice/129',
      "GET /query select * from Invoice where CustomerRef = '58' STARTPOSITION 1 MAXRESULTS 100",
    ])
    expect(requireProvider()).toBe(provider)
  })

  it('reads the environment on each call, so the default provider sees a refreshed token', async () => {
    respondWith(queryResponse('Account', []), queryResponse('Account', []))

    await provider.listAccounts()
    process.env.QUICKBOOKS_ACCESS_TOKEN = 'refreshed-token'
    await provider.listAccounts()

    expect(callAt(0).url.pathname).toBe(`/v3/company/${REALM_ID}/query`)
    expect(callAt(1).headers.get('authorization')).toBe('Bearer refreshed-token')
  })

  it('uses a token function, realm id and sandbox flag from createProvider over the environment', async () => {
    const accessToken = vi.fn(async () => 'stored-token')
    const custom = createProvider({ accessToken, realmId: OTHER_REALM, sandbox: true })
    respondWith(queryResponse('Account', []))

    await custom.listAccounts()

    expect(accessToken).toHaveBeenCalledTimes(1)
    expect(callAt(0).headers.get('authorization')).toBe('Bearer stored-token')
    expect(callAt(0).url.origin).toBe('https://sandbox-quickbooks.api.intuit.com')
    expect(callAt(0).url.pathname).toBe(`/v3/company/${OTHER_REALM}/query`)
  })

  it('works without QUICKBOOKS_ACCESS_TOKEN when createProvider has a token', async () => {
    delete process.env.QUICKBOOKS_ACCESS_TOKEN
    respondWith(queryResponse('Account', []))

    await createProvider({ accessToken: 'fixed-token' }).listAccounts()

    expect(callAt(0).headers.get('authorization')).toBe('Bearer fixed-token')
  })

  it.each([
    [
      'a company name as the realm id',
      { realmId: 'Ada Lovelace Ltd' },
      /realmId must be the numeric/,
    ],
    ['an empty token', { accessToken: '' }, /accessToken must be a non-empty string or a function/],
    ['a numeric token', { accessToken: 42 }, /accessToken must be/],
    ['a string sandbox flag', { sandbox: 'true' }, /sandbox must be true or false/],
    ['options that are not an object', 'token', /options must be an object/],
  ])('createProvider throws a TypeError for %s', (_label, options, message) => {
    expect(() =>
      createProvider(options as unknown as Parameters<typeof createProvider>[0]),
    ).toThrow(message)
    expect(() =>
      createProvider(options as unknown as Parameters<typeof createProvider>[0]),
    ).toThrow(TypeError)
    expect(mockFetch).not.toHaveBeenCalled()
  })
})

describe('@molecule/api-accounting-quickbooks secrets', () => {
  it('registers every key it reads with the secrets registry', () => {
    expect(accountingQuickBooksSecretDefinitions.map((definition) => definition.key)).toEqual([
      'QUICKBOOKS_ACCESS_TOKEN',
      'QUICKBOOKS_REALM_ID',
      'QUICKBOOKS_VERIFIER_TOKEN',
      'QUICKBOOKS_SANDBOX',
      'QUICKBOOKS_BASE_URL',
    ])
    expect(getSecretDefinition('QUICKBOOKS_ACCESS_TOKEN')).toMatchObject({ required: true })
    expect(getSecretDefinition('QUICKBOOKS_REALM_ID')).toMatchObject({ required: true })
    expect(getSecretDefinition('QUICKBOOKS_VERIFIER_TOKEN')).toMatchObject({ required: false })
    expect(getSecretDefinition('QUICKBOOKS_SANDBOX')).toMatchObject({ required: false })
    expect(getSecretDefinition('QUICKBOOKS_BASE_URL')).toMatchObject({ required: false })
  })

  it("tells the token's one-hour expiry where it is configured", () => {
    expect(getSecretDefinition('QUICKBOOKS_ACCESS_TOKEN')?.description).toMatch(/EXPIRES one hour/)
  })

  it.each([
    ['QUICKBOOKS_REALM_ID', [REALM_ID], ['Ada Lovelace Ltd', '', '1'.repeat(33)]],
    ['QUICKBOOKS_SANDBOX', ['true', 'false', '1', '0', 'yes', 'no'], ['TRUE', 'on', 'sandbox']],
  ])(
    'validates %s with a pattern that matches its example and what the client accepts',
    (key, good, bad) => {
      const definition = getSecretDefinition(key)
      const pattern = new RegExp(definition?.pattern ?? '(?!)')

      expect(pattern.test(definition?.example ?? '')).toBe(true)
      for (const value of good) expect(pattern.test(value), value).toBe(true)
      for (const value of bad) expect(pattern.test(value), value).toBe(false)
    },
  )
})

describe('@molecule/api-accounting-quickbooks barrel', () => {
  it('exports exactly the documented runtime surface', () => {
    expect(Object.keys(quickbooks).sort()).toEqual([
      'QUICKBOOKS_ACCOUNT_MAX_PAGES',
      'QUICKBOOKS_DUPLICATE_NAME_CODE',
      'QUICKBOOKS_INVOICE_PAGE_SIZE',
      'QUICKBOOKS_ITEM_MAX_PAGES',
      'QUICKBOOKS_MAX_RESULTS',
      'QUICKBOOKS_MINOR_VERSION',
      'QUICKBOOKS_OBJECT_NOT_FOUND_CODE',
      'QUICKBOOKS_PRODUCTION_BASE_URL',
      'QUICKBOOKS_SANDBOX_BASE_URL',
      'QUICKBOOKS_SIGNATURE_HEADER',
      'QUICKBOOKS_STALE_OBJECT_CODE',
      'QUICKBOOKS_TIMEOUT_MS',
      'QuickBooksApiError',
      'accountingQuickBooksSecretDefinitions',
      'createProvider',
      'provider',
      'quickBooksRequest',
      'quoteQueryLiteral',
      'verifyWebhookSignature',
    ])
  })
})
