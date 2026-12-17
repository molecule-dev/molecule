/**
 * Tests for the Xero provider wiring: options, bonding through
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

import * as xero from '../index.js'
import { accountingXeroSecretDefinitions, createProvider, provider } from '../index.js'
import {
  callAt,
  callLines,
  CONTACT_ID,
  INVOICE_ID,
  jsonResponse,
  mockFetch,
  respondWith,
  TENANT_ID,
  useXeroTestEnv,
  xeroContact,
  xeroInvoice,
} from './helpers.js'

const OTHER_TENANT = '0e9d8c7b-6a5f-4e3d-8c1b-a09f8e7d6c5b'

describe('@molecule/api-accounting-xero provider', () => {
  useXeroTestEnv()

  beforeEach(() => {
    unbond(BOND_TYPE)
  })

  it("is named 'xero' and implements every AccountingProvider method", () => {
    expect(provider.name).toBe('xero')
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
      jsonResponse(200, { Contacts: [xeroContact(CONTACT_ID, 'Ada Lovelace Ltd')] }),
      jsonResponse(200, { Contacts: [xeroContact(CONTACT_ID, 'Ada Lovelace Ltd')] }),
      jsonResponse(200, { Invoices: [xeroInvoice()] }),
      jsonResponse(200, { Invoices: [xeroInvoice()] }),
      jsonResponse(200, { Invoices: [xeroInvoice()] }),
      jsonResponse(200, { Accounts: [] }),
    )

    await expect(
      upsertContact({ id: CONTACT_ID, name: 'Ada Lovelace Ltd' }),
    ).resolves.toMatchObject({
      id: CONTACT_ID,
    })
    await expect(getContact(CONTACT_ID)).resolves.toMatchObject({ name: 'Ada Lovelace Ltd' })
    await expect(
      createInvoice({
        type: 'receivable',
        contactId: CONTACT_ID,
        lineItems: [{ description: 'Pro plan', quantity: 1, unitAmount: 49.95 }],
      }),
    ).resolves.toMatchObject({ id: INVOICE_ID })
    await expect(getInvoice(INVOICE_ID)).resolves.toMatchObject({ status: 'authorised' })
    await expect(listInvoices({ contactId: CONTACT_ID })).resolves.toHaveLength(1)
    await expect(listAccounts()).resolves.toEqual([])

    expect(callLines()).toEqual([
      `POST /Contacts/${CONTACT_ID}`,
      `GET /Contacts/${CONTACT_ID}`,
      'PUT /Invoices',
      `GET /Invoices/${INVOICE_ID}`,
      'GET /Invoices',
      'GET /Accounts',
    ])
    expect(requireProvider()).toBe(provider)
  })

  it('reads the environment on each call, so the default provider sees a refreshed token', async () => {
    respondWith(jsonResponse(200, { Accounts: [] }), jsonResponse(200, { Accounts: [] }))

    await provider.listAccounts()
    process.env.XERO_ACCESS_TOKEN = 'refreshed-token'
    await provider.listAccounts()

    expect(callAt(0).headers.get('xero-tenant-id')).toBe(TENANT_ID)
    expect(callAt(1).headers.get('authorization')).toBe('Bearer refreshed-token')
  })

  it('uses a token function and tenant id from createProvider over the environment', async () => {
    const accessToken = vi.fn(async () => 'stored-token')
    const custom = createProvider({ accessToken, tenantId: OTHER_TENANT })
    respondWith(jsonResponse(200, { Accounts: [] }))

    await custom.listAccounts()

    expect(accessToken).toHaveBeenCalledTimes(1)
    expect(callAt(0).headers.get('authorization')).toBe('Bearer stored-token')
    expect(callAt(0).headers.get('xero-tenant-id')).toBe(OTHER_TENANT)
  })

  it('works without XERO_ACCESS_TOKEN when createProvider has a token', async () => {
    delete process.env.XERO_ACCESS_TOKEN
    respondWith(jsonResponse(200, { Accounts: [] }))

    await createProvider({ accessToken: 'fixed-token' }).listAccounts()

    expect(callAt(0).headers.get('authorization')).toBe('Bearer fixed-token')
  })

  it.each([
    [
      'an organisation name as the tenant id',
      { tenantId: 'Demo Company (US)' },
      /tenantId must be the organisation tenant id/,
    ],
    ['an empty token', { accessToken: '' }, /accessToken must be a non-empty string or a function/],
    ['a numeric token', { accessToken: 42 }, /accessToken must be/],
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

describe('@molecule/api-accounting-xero secrets', () => {
  it('registers every key it reads with the secrets registry', () => {
    expect(accountingXeroSecretDefinitions.map((definition) => definition.key)).toEqual([
      'XERO_ACCESS_TOKEN',
      'XERO_TENANT_ID',
      'XERO_WEBHOOK_KEY',
      'XERO_BASE_URL',
    ])
    expect(getSecretDefinition('XERO_ACCESS_TOKEN')).toMatchObject({ required: true })
    expect(getSecretDefinition('XERO_TENANT_ID')).toMatchObject({ required: true })
    expect(getSecretDefinition('XERO_WEBHOOK_KEY')).toMatchObject({ required: false })
    expect(getSecretDefinition('XERO_BASE_URL')).toMatchObject({ required: false })
  })

  it("tells the token's 30-minute expiry where it is configured", () => {
    expect(getSecretDefinition('XERO_ACCESS_TOKEN')?.description).toMatch(/EXPIRES 30 minutes/)
  })

  it("validates the tenant id's format with a pattern matching its example", () => {
    const definition = getSecretDefinition('XERO_TENANT_ID')
    const pattern = new RegExp(definition?.pattern ?? '(?!)')

    expect(pattern.test(definition?.example ?? '')).toBe(true)
    expect(pattern.test(TENANT_ID)).toBe(true)
    expect(pattern.test('Demo Company (US)')).toBe(false)
  })
})

describe('@molecule/api-accounting-xero barrel', () => {
  it('exports exactly the documented runtime surface', () => {
    expect(Object.keys(xero).sort()).toEqual([
      'XERO_CONTACT_SEARCH_MAX_PAGES',
      'XERO_DEFAULT_BASE_URL',
      'XERO_SIGNATURE_HEADER',
      'XERO_TIMEOUT_MS',
      'XeroApiError',
      'accountingXeroSecretDefinitions',
      'createProvider',
      'provider',
      'verifyWebhookSignature',
      'xeroRequest',
    ])
  })
})
