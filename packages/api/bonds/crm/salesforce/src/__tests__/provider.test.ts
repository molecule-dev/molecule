/**
 * Tests for the Salesforce provider wiring: options, bonding through
 * `@molecule/api-crm`, secrets registration and the public barrel.
 *
 * @module
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

import { unbond } from '@molecule/api-bond'
import type { CrmProvider } from '@molecule/api-crm'
import {
  BOND_TYPE,
  createDeal,
  findContactByEmail,
  requireProvider,
  setProvider,
  updateDeal,
  upsertContact,
} from '@molecule/api-crm'
import { getSecretDefinition } from '@molecule/api-secrets'

import * as salesforce from '../index.js'
import { createProvider, crmSalesforceSecretDefinitions, provider } from '../index.js'
import {
  callLines,
  CONTACT_ID,
  contactRecord,
  created,
  DEAL_ID,
  jsonResponse,
  opportunityRecord,
  queryResult,
  respondWith,
  soqlAt,
  useSalesforceTestEnv,
} from './helpers.js'

const METHODS: ReadonlyArray<keyof CrmProvider> = [
  'createDeal',
  'deleteContact',
  'findContactByEmail',
  'getContact',
  'getDeal',
  'listContacts',
  'listDeals',
  'updateDeal',
  'upsertContact',
]

describe('@molecule/api-crm-salesforce provider', () => {
  useSalesforceTestEnv()

  beforeEach(() => {
    unbond(BOND_TYPE)
  })

  it('implements every CrmProvider method, and only those', () => {
    expect(Object.keys(provider).sort()).toEqual([...METHODS])
    for (const method of METHODS) expect(typeof provider[method]).toBe('function')
    expect(Object.keys(createProvider({})).sort()).toEqual([...METHODS])
  })

  it('serves the @molecule/api-crm convenience functions once bonded', async () => {
    setProvider(provider)
    expect(requireProvider()).toBe(provider)
    respondWith(
      queryResult([]),
      created(CONTACT_ID),
      queryResult([contactRecord(CONTACT_ID)]),
      queryResult([contactRecord(CONTACT_ID)]),
      created(DEAL_ID),
      queryResult([opportunityRecord(DEAL_ID)]),
      jsonResponse(204),
      queryResult([opportunityRecord(DEAL_ID, { StageName: 'Closed Won' })]),
    )

    const contact = await upsertContact({ email: 'ada@example.com', firstName: 'Ada' })
    const found = await findContactByEmail('ada@example.com')
    const deal = await createDeal({ name: 'Pro', stage: 'Prospecting', closeDate: '2026-12-31' })
    const won = await updateDeal(deal.id, { stage: 'Closed Won' })

    expect(contact.id).toBe(CONTACT_ID)
    expect(found?.id).toBe(CONTACT_ID)
    expect(won.stage).toBe('Closed Won')
    expect(callLines()).toEqual([
      'GET /query',
      'POST /sobjects/Contact',
      'GET /query',
      'GET /query',
      'POST /sobjects/Opportunity',
      'GET /query',
      `PATCH /sobjects/Opportunity/${DEAL_ID}`,
      'GET /query',
    ])
  })

  it('reads contactFields / dealFields on every read', async () => {
    const crm = createProvider({ contactFields: ['Title'], dealFields: ['Probability'] })
    respondWith(queryResult([]), queryResult([]))

    await crm.getContact(CONTACT_ID)
    await crm.getDeal(DEAL_ID)

    expect(soqlAt(0)).toMatch(/^SELECT .*Account\.Name, Title FROM Contact/)
    expect(soqlAt(1)).toMatch(/AccountId, Probability, \(SELECT ContactId/)
  })

  it.each([
    ['a non-object', 'x', /createProvider options must be an object/],
    ['a non-object fieldMap', { fieldMap: 'Company__c' }, /fieldMap must be an object/],
    [
      'a fieldMap entry that is not a field name',
      { fieldMap: { company: 'Account.Name' } },
      /fieldMap\.company must be a Salesforce field API name/,
    ],
    [
      'an injection attempt in contactFields',
      { contactFields: ['Id FROM User --'] },
      /contactFields entry must be a Salesforce field API name/,
    ],
    [
      'dealFields that are not a list',
      { dealFields: 'Probability' },
      /dealFields must be an array of field API names/,
    ],
  ])('rejects %s as options', (_label, options, message) => {
    expect(() => createProvider(options as never)).toThrow(message)
  })

  it('registers its secrets with @molecule/api-secrets', () => {
    expect(crmSalesforceSecretDefinitions.map((definition) => definition.key)).toEqual([
      'SALESFORCE_INSTANCE_URL',
      'SALESFORCE_ACCESS_TOKEN',
      'SALESFORCE_CLIENT_ID',
      'SALESFORCE_CLIENT_SECRET',
      'SALESFORCE_REFRESH_TOKEN',
      'SALESFORCE_API_VERSION',
      'SALESFORCE_BASE_URL',
    ])
    expect(getSecretDefinition('SALESFORCE_INSTANCE_URL')).toMatchObject({ required: true })
    for (const key of ['SALESFORCE_ACCESS_TOKEN', 'SALESFORCE_CLIENT_ID', 'SALESFORCE_BASE_URL']) {
      expect(getSecretDefinition(key)).toMatchObject({ required: false })
    }
    expect(getSecretDefinition('SALESFORCE_API_VERSION')).toMatchObject({ default: '62.0' })
  })

  it('exports the documented public surface', () => {
    expect(Object.keys(salesforce).sort()).toEqual([
      'SALESFORCE_DEFAULT_API_VERSION',
      'SALESFORCE_DEFAULT_PAGE_SIZE',
      'SALESFORCE_LAST_NAME_PLACEHOLDER',
      'SALESFORCE_MAX_PAGE_SIZE',
      'SALESFORCE_TIMEOUT_MS',
      'SalesforceApiError',
      'clearSalesforceTokenCache',
      'createNote',
      'createProvider',
      'createTask',
      'crmSalesforceSecretDefinitions',
      'escapeSoqlString',
      'provider',
      'salesforceRequest',
      'soqlString',
      'toId18',
    ])
  })
})
