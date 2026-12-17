/**
 * Tests for the HubSpot contact operations.
 *
 * @module
 */

import { describe, expect, it, vi } from 'vitest'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

import { trackBondFailure } from '@molecule/api-analytics'
import type { CrmContact } from '@molecule/api-crm'

import { HubSpotApiError } from '../client.js'
import {
  deleteContact,
  findContactByEmail,
  getContact,
  listContacts,
  upsertContact,
} from '../contacts.js'
import {
  callAt,
  callLines,
  CONTACT_PROPS,
  CREATED_AT,
  errorResponse,
  hubspotObject,
  jsonResponse,
  mockFetch,
  rejectionOf,
  respondWith,
  UPDATED_AT,
  useHubSpotTestEnv,
} from './helpers.js'

/** Ada as HubSpot stores her. */
const adaObject = (extra: Record<string, string | null> = {}): Record<string, unknown> =>
  hubspotObject('51', {
    email: 'ada@example.com',
    firstname: 'Ada',
    lastname: 'Lovelace',
    phone: '+14155550100',
    company: 'Analytical Engines',
    lifecyclestage: 'lead',
    createdate: CREATED_AT,
    lastmodifieddate: UPDATED_AT,
    ...extra,
  })

/** Ada as the core represents her. */
const ada: CrmContact = {
  id: '51',
  email: 'ada@example.com',
  firstName: 'Ada',
  lastName: 'Lovelace',
  phone: '+14155550100',
  company: 'Analytical Engines',
  lifecycleStage: 'lead',
  createdAt: CREATED_AT,
  updatedAt: UPDATED_AT,
}

describe('HubSpot contacts', () => {
  useHubSpotTestEnv()

  describe('upsertContact', () => {
    it('updates the existing contact by email, then reads the full record back', async () => {
      respondWith(
        jsonResponse(200, hubspotObject('51', { firstname: 'Ada' })),
        jsonResponse(200, adaObject()),
      )

      const result = await upsertContact({ email: 'ada@example.com', firstName: 'Ada' })

      expect(result).toEqual(ada)
      expect(callLines()).toEqual([
        'PATCH /crm/v3/objects/contacts/ada%40example.com',
        'GET /crm/v3/objects/contacts/51',
      ])
      expect(callAt(0).query).toEqual({ idProperty: 'email' })
      expect(callAt(1).query).toEqual({ properties: CONTACT_PROPS })
    })

    it('writes only the fields present in the input', async () => {
      respondWith(jsonResponse(200, hubspotObject('51', {})), jsonResponse(200, adaObject()))

      await upsertContact({ email: 'ada@example.com', firstName: 'Ada', lastName: undefined })

      expect(callAt(0).body).toEqual({ properties: { email: 'ada@example.com', firstname: 'Ada' } })
    })

    it('maps every typed field to its HubSpot property', async () => {
      respondWith(jsonResponse(200, hubspotObject('51', {})), jsonResponse(200, adaObject()))

      await upsertContact({
        email: 'ada@example.com',
        firstName: 'Ada',
        lastName: 'Lovelace',
        phone: '+14155550100',
        company: 'Analytical Engines',
        lifecycleStage: 'customer',
      })

      expect(callAt(0).body).toEqual({
        properties: {
          email: 'ada@example.com',
          firstname: 'Ada',
          lastname: 'Lovelace',
          phone: '+14155550100',
          company: 'Analytical Engines',
          lifecyclestage: 'customer',
        },
      })
    })

    it('trims and lower-cases the email it matches and writes', async () => {
      respondWith(jsonResponse(200, hubspotObject('51', {})), jsonResponse(200, adaObject()))

      await upsertContact({ email: '  Ada.Byron+crm@Example.COM ' })

      expect(callAt(0).path).toBe('/crm/v3/objects/contacts/ada.byron%2Bcrm%40example.com')
      expect(callAt(0).body).toEqual({ properties: { email: 'ada.byron+crm@example.com' } })
    })

    it('creates the contact when no contact has the email', async () => {
      respondWith(
        errorResponse(404, 'OBJECT_NOT_FOUND', 'resource not found'),
        jsonResponse(201, hubspotObject('51', { email: 'ada@example.com' })),
        jsonResponse(200, adaObject()),
      )

      const result = await upsertContact({ email: 'ada@example.com', firstName: 'Ada' })

      expect(result).toEqual(ada)
      expect(callLines()).toEqual([
        'PATCH /crm/v3/objects/contacts/ada%40example.com',
        'POST /crm/v3/objects/contacts',
        'GET /crm/v3/objects/contacts/51',
      ])
      expect(callAt(1).query).toEqual({})
      expect(callAt(1).body).toEqual({ properties: { email: 'ada@example.com', firstname: 'Ada' } })
      expect(trackBondFailure).not.toHaveBeenCalled()
    })

    it('updates by email again when a concurrent call created the contact first (409)', async () => {
      respondWith(
        errorResponse(404, 'OBJECT_NOT_FOUND', 'resource not found'),
        errorResponse(409, 'CONFLICT', 'Contact already exists. Existing ID: 51'),
        jsonResponse(200, hubspotObject('51', {})),
        jsonResponse(200, adaObject()),
      )

      await expect(upsertContact({ email: 'ada@example.com', firstName: 'Ada' })).resolves.toEqual(
        ada,
      )
      expect(callLines()).toEqual([
        'PATCH /crm/v3/objects/contacts/ada%40example.com',
        'POST /crm/v3/objects/contacts',
        'PATCH /crm/v3/objects/contacts/ada%40example.com',
        'GET /crm/v3/objects/contacts/51',
      ])
      expect(trackBondFailure).not.toHaveBeenCalled()
    })

    it('throws a CONFLICT error when the email is taken but matches no primary email', async () => {
      respondWith(
        errorResponse(404, 'OBJECT_NOT_FOUND', 'resource not found'),
        errorResponse(409, 'CONFLICT', 'Contact already exists'),
        errorResponse(404, 'OBJECT_NOT_FOUND', 'resource not found'),
      )

      const error = await rejectionOf(() => upsertContact({ email: 'ada@example.com' }))

      expect(error).toBeInstanceOf(HubSpotApiError)
      expect(error).toMatchObject({ status: 409, category: 'CONFLICT', operation: 'upsertContact' })
      expect((error as Error).message).toContain('secondary email')
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'crm-hubspot',
        operation: 'upsertContact',
        error: { name: 'HubSpotEmailConflict' },
        detail: 'CONFLICT',
      })
    })

    it.each([
      ['no email', { firstName: 'Ada' }],
      ['an empty email', { email: '' }],
      ['a blank email', { email: '   ' }],
      ['a non-string email', { email: 42 }],
    ])('throws a TypeError for %s without calling HubSpot', async (_label, input) => {
      const error = await rejectionOf(() => upsertContact(input as never))

      expect(error).toBeInstanceOf(TypeError)
      expect((error as Error).message).toContain('upsertContact needs input.email')
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('throws a TypeError for a missing input object', async () => {
      await expect(upsertContact(undefined as never)).rejects.toBeInstanceOf(TypeError)
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('sends custom properties as HubSpot strings, null clearing the property', async () => {
      respondWith(
        jsonResponse(200, hubspotObject('51', {})),
        jsonResponse(
          200,
          adaObject({ plan_tier: 'pro', seats: '3', beta: 'true', legacy_id: null }),
        ),
      )

      const result = await upsertContact({
        email: 'ada@example.com',
        properties: { plan_tier: 'pro', seats: 3, beta: true, legacy_id: null },
      })

      expect(callAt(0).body).toEqual({
        properties: {
          plan_tier: 'pro',
          seats: '3',
          beta: 'true',
          legacy_id: '',
          email: 'ada@example.com',
        },
      })
      expect(callAt(1).query.properties).toBe(`${CONTACT_PROPS},plan_tier,seats,beta,legacy_id`)
      expect(result.properties).toEqual({
        plan_tier: 'pro',
        seats: '3',
        beta: 'true',
        legacy_id: null,
      })
    })

    it('lets a typed field win over the same property in properties', async () => {
      respondWith(jsonResponse(200, hubspotObject('51', {})), jsonResponse(200, adaObject()))

      await upsertContact({
        email: 'ada@example.com',
        firstName: 'Ada',
        properties: { firstname: 'Augusta', email: 'other@example.com', jobtitle: 'Analyst' },
      })

      expect(callAt(0).body).toEqual({
        properties: { firstname: 'Ada', email: 'ada@example.com', jobtitle: 'Analyst' },
      })
    })

    it('reads back extra configured properties besides the ones written', async () => {
      respondWith(jsonResponse(200, hubspotObject('51', {})), jsonResponse(200, adaObject()))

      await upsertContact({ email: 'ada@example.com', properties: { seats: 2 } }, [
        'plan_tier',
        'seats',
      ])

      expect(callAt(1).query.properties).toBe(`${CONTACT_PROPS},plan_tier,seats`)
    })

    it.each([
      ['NaN', Number.NaN],
      ['Infinity', Number.POSITIVE_INFINITY],
      ['an object', { nested: true }],
    ])(
      'throws a TypeError for a %s property value without calling HubSpot',
      async (_label, value) => {
        await expect(
          upsertContact({ email: 'ada@example.com', properties: { seats: value as never } }),
        ).rejects.toThrow(/HubSpot property 'seats' must be/)
        expect(mockFetch).not.toHaveBeenCalled()
      },
    )

    it('throws a TypeError when properties is not an object', async () => {
      await expect(
        upsertContact({ email: 'ada@example.com', properties: 'plan_tier=pro' as never }),
      ).rejects.toThrow(/properties must be an object/)
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it("surfaces HubSpot's validation error with its message", async () => {
      respondWith(
        errorResponse(404, 'OBJECT_NOT_FOUND', 'resource not found'),
        errorResponse(400, 'VALIDATION_ERROR', 'Property values were not valid: INVALID_EMAIL'),
      )

      const error = await rejectionOf(() => upsertContact({ email: 'not-an-email' }))

      expect(error).toMatchObject({
        status: 400,
        category: 'VALIDATION_ERROR',
        operation: 'upsertContact',
      })
      expect((error as Error).message).toContain('INVALID_EMAIL')
    })

    it('throws when the write response carries no record id', async () => {
      respondWith(jsonResponse(200, { status: 'ok' }))

      await expect(upsertContact({ email: 'ada@example.com' })).rejects.toThrow(
        'HubSpot upsertContact returned a body that is not a contact',
      )
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'crm-hubspot',
        operation: 'upsertContact',
        error: { name: 'HubSpotInvalidResponse' },
      })
    })

    it('throws when the written contact cannot be read back', async () => {
      respondWith(
        jsonResponse(200, hubspotObject('51', {})),
        errorResponse(404, 'OBJECT_NOT_FOUND', 'resource not found'),
      )

      await expect(upsertContact({ email: 'ada@example.com' })).rejects.toThrow(
        'HubSpot contact 51 was written but could not be read back',
      )
    })
  })

  describe('getContact', () => {
    it('reads the contact by id with the standard properties', async () => {
      respondWith(jsonResponse(200, adaObject()))

      await expect(getContact('51')).resolves.toEqual(ada)
      expect(callLines()).toEqual(['GET /crm/v3/objects/contacts/51'])
      expect(callAt(0).query).toEqual({ properties: CONTACT_PROPS })
    })

    it('resolves null for a missing contact without tracking a failure', async () => {
      respondWith(errorResponse(404, 'OBJECT_NOT_FOUND', 'resource not found'))

      await expect(getContact('999')).resolves.toBeNull()
      expect(trackBondFailure).not.toHaveBeenCalled()
    })

    it.each(['ada@example.com', '51/associations', '../deals', '', ' 51', '-1'])(
      'resolves null for %j, which cannot be a HubSpot id, without calling HubSpot',
      async (id) => {
        await expect(getContact(id)).resolves.toBeNull()
        expect(mockFetch).not.toHaveBeenCalled()
      },
    )

    it('leaves out empty fields and keeps unset custom properties as null', async () => {
      respondWith(
        jsonResponse(
          200,
          hubspotObject('52', {
            email: 'bob@example.com',
            firstname: '',
            lastname: null,
            plan_tier: null,
            jobtitle: 'Engineer',
            createdate: CREATED_AT,
            lastmodifieddate: UPDATED_AT,
          }),
        ),
      )

      await expect(getContact('52', ['plan_tier', 'jobtitle'])).resolves.toEqual({
        id: '52',
        email: 'bob@example.com',
        properties: { plan_tier: null, jobtitle: 'Engineer' },
        createdAt: CREATED_AT,
        updatedAt: UPDATED_AT,
      })
      expect(callAt(0).query.properties).toBe(`${CONTACT_PROPS},plan_tier,jobtitle`)
    })

    it('throws for a HubSpot error other than 404', async () => {
      respondWith(errorResponse(500, 'INTERNAL_ERROR', 'internal error'))

      await expect(getContact('51')).rejects.toMatchObject({ status: 500, operation: 'getContact' })
    })

    it('throws when the body is not a contact', async () => {
      respondWith(jsonResponse(200, { id: 51, properties: {} }))

      await expect(getContact('51')).rejects.toThrow(
        'HubSpot getContact returned a body that is not a contact',
      )
    })
  })

  describe('findContactByEmail', () => {
    it('reads the contact by its email as the id property — never through search', async () => {
      respondWith(jsonResponse(200, adaObject()))

      await expect(findContactByEmail('ada@example.com')).resolves.toEqual(ada)
      expect(callLines()).toEqual(['GET /crm/v3/objects/contacts/ada%40example.com'])
      expect(callAt(0).query).toEqual({ properties: CONTACT_PROPS, idProperty: 'email' })
    })

    it('matches case-insensitively by normalizing the email', async () => {
      respondWith(jsonResponse(200, adaObject()))

      await findContactByEmail(' ADA@Example.com ')

      expect(callAt(0).path).toBe('/crm/v3/objects/contacts/ada%40example.com')
    })

    it('encodes characters that would change the path', async () => {
      respondWith(errorResponse(404, 'OBJECT_NOT_FOUND', 'resource not found'))

      await findContactByEmail('a/b?c#d@example.com')

      expect(callAt(0).path).toBe('/crm/v3/objects/contacts/a%2Fb%3Fc%23d%40example.com')
      expect(callAt(0).query).toEqual({ properties: CONTACT_PROPS, idProperty: 'email' })
    })

    it('resolves null when no contact has the email', async () => {
      respondWith(errorResponse(404, 'OBJECT_NOT_FOUND', 'resource not found'))

      await expect(findContactByEmail('nobody@example.com')).resolves.toBeNull()
    })

    it('resolves null for a blank email without calling HubSpot', async () => {
      await expect(findContactByEmail('  ')).resolves.toBeNull()
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('throws a TypeError for a non-string email', async () => {
      await expect(findContactByEmail(undefined as never)).rejects.toBeInstanceOf(TypeError)
      expect(mockFetch).not.toHaveBeenCalled()
    })
  })

  describe('deleteContact', () => {
    it('archives the contact by id', async () => {
      respondWith(jsonResponse(204))

      await expect(deleteContact('51')).resolves.toBeUndefined()
      expect(callLines()).toEqual(['DELETE /crm/v3/objects/contacts/51'])
    })

    it('resolves when the contact is already gone', async () => {
      respondWith(errorResponse(404, 'OBJECT_NOT_FOUND', 'resource not found'))

      await expect(deleteContact('51')).resolves.toBeUndefined()
      expect(trackBondFailure).not.toHaveBeenCalled()
    })

    it('throws a TypeError naming findContactByEmail when given an email', async () => {
      const error = await rejectionOf(() => deleteContact('ada@example.com'))

      expect(error).toBeInstanceOf(TypeError)
      expect((error as Error).message).toContain('findContactByEmail()')
      expect((error as Error).message).not.toContain('ada@example.com')
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('throws a TypeError for a path fragment instead of deleting something else', async () => {
      await expect(deleteContact('51/../52')).rejects.toBeInstanceOf(TypeError)
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('throws when HubSpot fails', async () => {
      respondWith(errorResponse(403, 'MISSING_SCOPES', 'This app lacks the required scopes'))

      await expect(deleteContact('51')).rejects.toMatchObject({
        status: 403,
        category: 'MISSING_SCOPES',
      })
    })
  })

  describe('listContacts', () => {
    it('reads the first page with the maximum page size and the standard properties', async () => {
      respondWith(
        jsonResponse(200, {
          results: [adaObject()],
          paging: { next: { after: '52', link: 'https://api.hubapi.com/…' } },
        }),
      )

      await expect(listContacts()).resolves.toEqual({ items: [ada], nextCursor: '52' })
      expect(callLines()).toEqual(['GET /crm/v3/objects/contacts'])
      expect(callAt(0).query).toEqual({ limit: '100', properties: CONTACT_PROPS })
    })

    it('passes the cursor back as after and omits nextCursor on the last page', async () => {
      respondWith(jsonResponse(200, { results: [] }))

      const page = await listContacts({ cursor: '52', limit: 10 }, ['plan_tier'])

      expect(page).toEqual({ items: [] })
      expect(page).not.toHaveProperty('nextCursor')
      expect(callAt(0).query).toEqual({
        limit: '10',
        after: '52',
        properties: `${CONTACT_PROPS},plan_tier`,
      })
    })

    it.each([
      [500, '100'],
      [0, '1'],
      [-5, '1'],
      [2.7, '2'],
      [Number.NaN, '100'],
    ])('clamps limit %s to %s', async (limit, sent) => {
      respondWith(jsonResponse(200, { results: [] }))

      await listContacts({ limit })

      expect(callAt(0).query.limit).toBe(sent)
    })

    it('throws a TypeError for an empty cursor', async () => {
      await expect(listContacts({ cursor: '' })).rejects.toThrow(/cursor must be the nextCursor/)
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('throws when the body is not a contact list', async () => {
      respondWith(jsonResponse(200, { items: [] }))

      await expect(listContacts()).rejects.toThrow(
        'HubSpot listContacts returned a body that is not a contact list',
      )
    })

    it('throws when a result is not a contact', async () => {
      respondWith(jsonResponse(200, { results: [{ properties: {} }] }))

      await expect(listContacts()).rejects.toBeInstanceOf(HubSpotApiError)
    })
  })
})
