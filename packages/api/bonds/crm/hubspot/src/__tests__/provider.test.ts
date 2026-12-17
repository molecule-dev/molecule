/**
 * Tests for the HubSpot provider wiring: options, bonding through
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

import * as hubspot from '../index.js'
import { createProvider, crmHubspotSecretDefinitions, provider } from '../index.js'
import {
  callAt,
  callLines,
  CONTACT_PROPS,
  DEAL_PROPS,
  errorResponse,
  hubspotObject,
  jsonResponse,
  respondWith,
  useHubSpotTestEnv,
} from './helpers.js'

const METHODS = [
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

describe('@molecule/api-crm-hubspot provider', () => {
  useHubSpotTestEnv()

  beforeEach(() => {
    unbond(BOND_TYPE)
  })

  it('implements every CrmProvider method', () => {
    expect(Object.keys(provider).sort()).toEqual(METHODS)
    for (const method of METHODS) {
      expect(typeof provider[method as keyof typeof provider]).toBe('function')
    }
  })

  it('reads the configured custom contact properties on every contact read', async () => {
    respondWith(
      jsonResponse(
        200,
        hubspotObject('51', { email: 'ada@example.com', plan_tier: 'pro', jobtitle: null }),
      ),
      jsonResponse(200, { results: [] }),
    )
    const custom = createProvider({ contactProperties: ['plan_tier', 'jobtitle'] })

    const contact = await custom.getContact('51')
    await custom.listContacts()

    expect(contact?.properties).toEqual({ plan_tier: 'pro', jobtitle: null })
    expect(callAt(0).query.properties).toBe(`${CONTACT_PROPS},plan_tier,jobtitle`)
    expect(callAt(1).query.properties).toBe(`${CONTACT_PROPS},plan_tier,jobtitle`)
  })

  it('reads the configured custom deal properties on every deal read', async () => {
    respondWith(
      jsonResponse(200, hubspotObject('9001', { dealname: 'D', dealstage: 's', seats: '25' })),
    )
    const custom = createProvider({ dealProperties: ['seats'] })

    const deal = await custom.getDeal('9001')

    expect(deal?.properties).toEqual({ seats: '25' })
    expect(callAt(0).query.properties).toBe(`${DEAL_PROPS},seats`)
  })

  it('does not share options between providers', async () => {
    respondWith(jsonResponse(200, hubspotObject('51', {})))
    createProvider({ contactProperties: ['plan_tier'] })

    await provider.getContact('51')

    expect(callAt(0).query.properties).toBe(CONTACT_PROPS)
  })

  it.each([
    ['a string', { contactProperties: 'plan_tier' }],
    ['an empty name', { dealProperties: [''] }],
    ['a non-string name', { contactProperties: [42] }],
  ])('throws a TypeError for %s in the options', (_label, options) => {
    expect(() => createProvider(options as never)).toThrow(/internal property names/)
  })

  describe('bonded through @molecule/api-crm', () => {
    it('serves the core convenience functions', async () => {
      setProvider(provider)
      respondWith(
        jsonResponse(200, hubspotObject('51', {})),
        jsonResponse(200, hubspotObject('51', { email: 'ada@example.com' })),
        jsonResponse(200, hubspotObject('51', { email: 'ada@example.com' })),
        jsonResponse(201, hubspotObject('9001', {})),
        jsonResponse(200, hubspotObject('9001', { dealname: 'D', dealstage: 's' })),
        jsonResponse(200, hubspotObject('9001', {})),
        jsonResponse(200, hubspotObject('9001', { dealname: 'D', dealstage: 'closedwon' })),
      )

      const contact = await upsertContact({ email: 'ada@example.com' })
      await expect(findContactByEmail('ada@example.com')).resolves.toMatchObject({ id: '51' })
      const deal = await createDeal({ name: 'D', stage: 's', contactIds: [contact.id] })
      await expect(updateDeal(deal.id, { stage: 'closedwon' })).resolves.toMatchObject({
        stage: 'closedwon',
      })

      expect(callLines()).toEqual([
        'PATCH /crm/v3/objects/contacts/ada%40example.com',
        'GET /crm/v3/objects/contacts/51',
        'GET /crm/v3/objects/contacts/ada%40example.com',
        'POST /crm/v3/objects/deals',
        'GET /crm/v3/objects/deals/9001',
        'PATCH /crm/v3/objects/deals/9001',
        'GET /crm/v3/objects/deals/9001',
      ])
    })

    it('reaches the rest of the interface through requireProvider', async () => {
      setProvider(provider)
      respondWith(errorResponse(404, 'OBJECT_NOT_FOUND', 'resource not found'))

      await expect(requireProvider().getDeal('9001')).resolves.toBeNull()
    })

    it('throws the config-missing error through the core when the token is absent', async () => {
      setProvider(provider)
      delete process.env.HUBSPOT_ACCESS_TOKEN

      await expect(upsertContact({ email: 'ada@example.com' })).rejects.toMatchObject({
        statusCode: 503,
        errorKey: 'config.notConfigured',
      })
    })
  })

  describe('secrets', () => {
    it('defines the access token as required and the client secret and base URL as optional', () => {
      expect(crmHubspotSecretDefinitions.map(({ key, required }) => ({ key, required }))).toEqual([
        { key: 'HUBSPOT_ACCESS_TOKEN', required: true },
        { key: 'HUBSPOT_CLIENT_SECRET', required: false },
        { key: 'HUBSPOT_BASE_URL', required: false },
      ])
    })

    it('registers every definition with the secrets registry at import time', () => {
      for (const definition of crmHubspotSecretDefinitions) {
        expect(getSecretDefinition(definition.key)).toEqual(definition)
      }
    })

    it('gives every secret a description, a help URL and an example', () => {
      for (const definition of crmHubspotSecretDefinitions) {
        expect(definition.description).not.toBe('')
        expect(definition.helpUrl).toMatch(/^https:\/\/developers\.hubspot\.com\//)
        expect(definition.example).not.toBe('')
      }
    })
  })
})

describe('@molecule/api-crm-hubspot barrel', () => {
  it('exports exactly the documented runtime surface', () => {
    expect(Object.keys(hubspot).sort()).toEqual([
      'HUBSPOT_DEFAULT_BASE_URL',
      'HUBSPOT_SIGNATURE_HEADER',
      'HUBSPOT_TIMEOUT_MS',
      'HUBSPOT_TIMESTAMP_HEADER',
      'HUBSPOT_WEBHOOK_TOLERANCE_MS',
      'HubSpotApiError',
      'createProvider',
      'crmHubspotSecretDefinitions',
      'hubspotRequest',
      'provider',
      'verifyWebhookSignature',
    ])
  })
})
