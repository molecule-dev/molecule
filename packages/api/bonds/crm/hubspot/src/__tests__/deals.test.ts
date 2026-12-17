/**
 * Tests for the HubSpot deal operations and their associations.
 *
 * @module
 */

import { describe, expect, it, vi } from 'vitest'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

import { trackBondFailure } from '@molecule/api-analytics'
import type { CrmDeal } from '@molecule/api-crm'

import { HubSpotApiError } from '../client.js'
import { createDeal, DEAL_ASSOCIATION_TYPE_IDS, getDeal, listDeals, updateDeal } from '../deals.js'
import {
  callAt,
  callLines,
  CREATED_AT,
  DEAL_PROPS,
  errorResponse,
  hubspotObject,
  jsonResponse,
  mockFetch,
  rejectionOf,
  respondWith,
  UPDATED_AT,
  useHubSpotTestEnv,
} from './helpers.js'

/**
 * Builds a v3 `associations` block as a HubSpot read embeds it.
 * @param type - The association type label.
 * @param ids - The associated ids.
 * @param after - A paging cursor, when HubSpot truncated the block.
 * @returns The block.
 */
const block = (type: string, ids: string[], after?: string): Record<string, unknown> => ({
  results: ids.map((id) => ({ id, type })),
  ...(after === undefined ? {} : { paging: { next: { after, link: 'https://api.hubapi.com/…' } } }),
})

/**
 * Builds a HubSpot deal.
 * @param id - The deal id.
 * @param properties - Properties to change or add.
 * @param associations - The embedded `associations` block, if any.
 * @returns The deal as HubSpot returns it.
 */
const dealObject = (
  id: string,
  properties: Record<string, string | null> = {},
  associations?: Record<string, unknown>,
): Record<string, unknown> =>
  hubspotObject(
    id,
    {
      dealname: 'Pro plan',
      dealstage: 'appointmentscheduled',
      pipeline: 'default',
      amount: '1200',
      deal_currency_code: 'USD',
      closedate: '2026-12-31T00:00:00Z',
      createdate: CREATED_AT,
      hs_lastmodifieddate: UPDATED_AT,
      ...properties,
    },
    associations === undefined ? {} : { associations },
  )

/** The deal fixture as the core represents it (no associations). */
const proPlan: CrmDeal = {
  id: '9001',
  name: 'Pro plan',
  stage: 'appointmentscheduled',
  pipeline: 'default',
  amount: 1200,
  currency: 'USD',
  closeDate: '2026-12-31T00:00:00Z',
  contactIds: [],
  companyIds: [],
  createdAt: CREATED_AT,
  updatedAt: UPDATED_AT,
}

/** The read query every deal read sends. */
const READ_QUERY = { properties: DEAL_PROPS, associations: 'contacts,companies' }

/**
 * Builds a v4 association list page.
 * @param ids - The associated ids (numbers on the wire).
 * @param after - The next-page cursor, if any.
 * @returns The response.
 */
const v4Page = (ids: number[], after?: string): Response =>
  jsonResponse(200, {
    results: ids.map((toObjectId) => ({
      toObjectId,
      associationTypes: [{ category: 'HUBSPOT_DEFINED', typeId: 3, label: null }],
    })),
    ...(after === undefined ? {} : { paging: { next: { after } } }),
  })

describe('HubSpot deals', () => {
  useHubSpotTestEnv()

  describe('createDeal', () => {
    it('creates the deal with its associations in one call, then reads it back', async () => {
      respondWith(
        jsonResponse(201, dealObject('9001')),
        jsonResponse(
          200,
          dealObject(
            '9001',
            {},
            {
              contacts: block('deal_to_contact', ['51', '52']),
              companies: block('deal_to_company', ['700']),
            },
          ),
        ),
      )

      const deal = await createDeal({
        name: 'Pro plan',
        stage: 'appointmentscheduled',
        pipeline: 'default',
        amount: 1200,
        currency: 'USD',
        closeDate: '2026-12-31',
        contactIds: ['51', '52', '51'],
        companyIds: ['700'],
      })

      expect(deal).toEqual({ ...proPlan, contactIds: ['51', '52'], companyIds: ['700'] })
      expect(callLines()).toEqual(['POST /crm/v3/objects/deals', 'GET /crm/v3/objects/deals/9001'])
      expect(callAt(0).body).toEqual({
        properties: {
          dealname: 'Pro plan',
          dealstage: 'appointmentscheduled',
          pipeline: 'default',
          amount: '1200',
          deal_currency_code: 'USD',
          closedate: '2026-12-31',
        },
        associations: [
          {
            to: { id: '51' },
            types: [{ associationCategory: 'HUBSPOT_DEFINED', associationTypeId: 3 }],
          },
          {
            to: { id: '52' },
            types: [{ associationCategory: 'HUBSPOT_DEFINED', associationTypeId: 3 }],
          },
          {
            to: { id: '700' },
            types: [{ associationCategory: 'HUBSPOT_DEFINED', associationTypeId: 5 }],
          },
        ],
      })
      expect(callAt(1).query).toEqual(READ_QUERY)
    })

    it("uses HubSpot's default deal → contact (3) and deal → company (5) association types", () => {
      expect(DEAL_ASSOCIATION_TYPE_IDS).toEqual({ contacts: 3, companies: 5 })
    })

    it('sends no associations and only the given fields when there are none', async () => {
      respondWith(jsonResponse(201, dealObject('9001')), jsonResponse(200, dealObject('9001')))

      await expect(
        createDeal({ name: 'Pro plan', stage: 'appointmentscheduled' }),
      ).resolves.toEqual(proPlan)
      expect(callAt(0).body).toEqual({
        properties: { dealname: 'Pro plan', dealstage: 'appointmentscheduled' },
      })
    })

    it('writes custom properties and reads them back', async () => {
      respondWith(
        jsonResponse(201, dealObject('9001')),
        jsonResponse(200, dealObject('9001', { seats: '25', hs_priority: 'high' })),
      )

      const deal = await createDeal(
        {
          name: 'Pro plan',
          stage: 'appointmentscheduled',
          amount: 1200.5,
          properties: { seats: 25 },
        },
        ['hs_priority'],
      )

      expect(callAt(0).body).toMatchObject({ properties: { amount: '1200.5', seats: '25' } })
      expect(callAt(1).query.properties).toBe(`${DEAL_PROPS},hs_priority,seats`)
      expect(deal.properties).toEqual({ seats: '25', hs_priority: 'high' })
    })

    it.each([
      ['no name', { stage: 'closedwon' }, /input\.name must be a non-empty string/],
      ['a blank name', { name: ' ', stage: 'closedwon' }, /input\.name/],
      ['no stage', { name: 'Deal' }, /input\.stage .*internal id/],
      [
        'a contact email as an id',
        { name: 'D', stage: 's', contactIds: ['ada@example.com'] },
        /findContactByEmail/,
      ],
      [
        'a non-array companyIds',
        { name: 'D', stage: 's', companyIds: '700' },
        /companyIds must be an array/,
      ],
      [
        'a NaN amount',
        { name: 'D', stage: 's', amount: Number.NaN },
        /'amount' must be a finite number/,
      ],
    ])('throws a TypeError for %s without calling HubSpot', async (_label, input, message) => {
      const error = await rejectionOf(() => createDeal(input as never))

      expect(error).toBeInstanceOf(TypeError)
      expect((error as Error).message).toMatch(message)
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it("surfaces HubSpot's error for an unknown stage", async () => {
      respondWith(
        errorResponse(400, 'VALIDATION_ERROR', 'Property values were not valid: dealstage'),
      )

      await expect(createDeal({ name: 'Deal', stage: 'Won' })).rejects.toMatchObject({
        status: 400,
        category: 'VALIDATION_ERROR',
        operation: 'createDeal',
      })
    })

    it('throws when the create response carries no id', async () => {
      respondWith(jsonResponse(201, {}))

      await expect(createDeal({ name: 'Deal', stage: 's' })).rejects.toThrow(
        'HubSpot createDeal returned a body that is not a deal',
      )
    })
  })

  describe('getDeal', () => {
    it('reads the deal with its embedded associations, each id once', async () => {
      respondWith(
        jsonResponse(
          200,
          dealObject(
            '9001',
            {},
            {
              contacts: {
                results: [
                  { id: '51', type: 'deal_to_contact' },
                  { id: '51', type: 'decision_maker' },
                  { id: '52', type: 'deal_to_contact' },
                ],
              },
              companies: block('deal_to_company', ['700']),
            },
          ),
        ),
      )

      await expect(getDeal('9001')).resolves.toEqual({
        ...proPlan,
        contactIds: ['51', '52'],
        companyIds: ['700'],
      })
      expect(callLines()).toEqual(['GET /crm/v3/objects/deals/9001'])
      expect(callAt(0).query).toEqual(READ_QUERY)
    })

    it('reports empty association lists when HubSpot embeds none', async () => {
      respondWith(jsonResponse(200, dealObject('9001')))

      const deal = await getDeal('9001')

      expect(deal?.contactIds).toEqual([])
      expect(deal?.companyIds).toEqual([])
    })

    it('completes a truncated association block through the v4 list, following every page', async () => {
      respondWith(
        jsonResponse(
          200,
          dealObject('9001', {}, { contacts: block('deal_to_contact', ['51'], 'p2') }),
        ),
        v4Page([51, 52], 'next-1'),
        v4Page([53]),
      )

      const deal = await getDeal('9001')

      expect(deal?.contactIds).toEqual(['51', '52', '53'])
      expect(callLines()).toEqual([
        'GET /crm/v3/objects/deals/9001',
        'GET /crm/v4/objects/deals/9001/associations/contacts',
        'GET /crm/v4/objects/deals/9001/associations/contacts',
      ])
      expect(callAt(1).query).toEqual({ limit: '500' })
      expect(callAt(2).query).toEqual({ limit: '500', after: 'next-1' })
    })

    it('throws instead of looping when the v4 list repeats a cursor', async () => {
      respondWith(
        jsonResponse(
          200,
          dealObject('9001', {}, { contacts: block('deal_to_contact', ['51'], 'p2') }),
        ),
        v4Page([51], 'same'),
        v4Page([52], 'same'),
      )

      await expect(getDeal('9001')).rejects.toBeInstanceOf(HubSpotApiError)
      expect(mockFetch).toHaveBeenCalledTimes(3)
    })

    it('maps an unset amount and other empty fields to absent', async () => {
      respondWith(
        jsonResponse(
          200,
          dealObject('9001', {
            amount: '',
            pipeline: null,
            deal_currency_code: null,
            closedate: null,
          }),
        ),
      )

      const deal = await getDeal('9001')

      expect(deal).toEqual({
        id: '9001',
        name: 'Pro plan',
        stage: 'appointmentscheduled',
        contactIds: [],
        companyIds: [],
        createdAt: CREATED_AT,
        updatedAt: UPDATED_AT,
      })
    })

    it('resolves null for a missing deal', async () => {
      respondWith(errorResponse(404, 'OBJECT_NOT_FOUND', 'resource not found'))

      await expect(getDeal('9001')).resolves.toBeNull()
      expect(trackBondFailure).not.toHaveBeenCalled()
    })

    it('resolves null for an id that cannot be a HubSpot id, without calling HubSpot', async () => {
      await expect(getDeal('9001?archived=true')).resolves.toBeNull()
      expect(mockFetch).not.toHaveBeenCalled()
    })
  })

  describe('updateDeal', () => {
    it('patches only the given fields, then reads the deal back', async () => {
      respondWith(
        jsonResponse(200, dealObject('9001', { dealstage: 'closedwon' })),
        jsonResponse(200, dealObject('9001', { dealstage: 'closedwon' })),
      )

      const deal = await updateDeal('9001', { stage: 'closedwon', amount: 1500 })

      expect(deal.stage).toBe('closedwon')
      expect(callLines()).toEqual([
        'PATCH /crm/v3/objects/deals/9001',
        'GET /crm/v3/objects/deals/9001',
      ])
      expect(callAt(0).body).toEqual({ properties: { dealstage: 'closedwon', amount: '1500' } })
    })

    it('throws a 404 HubSpotApiError when the deal does not exist', async () => {
      respondWith(errorResponse(404, 'OBJECT_NOT_FOUND', 'resource not found'))

      const error = await rejectionOf(() => updateDeal('9001', { stage: 'closedwon' }))

      expect(error).toBeInstanceOf(HubSpotApiError)
      expect(error).toMatchObject({
        status: 404,
        category: 'OBJECT_NOT_FOUND',
        operation: 'updateDeal',
      })
      expect((error as Error).message).toBe('HubSpot has no deal with id 9001')
    })

    it('replaces the contact associations with exactly the given list', async () => {
      respondWith(
        jsonResponse(
          200,
          dealObject('9001', {}, { contacts: block('deal_to_contact', ['51', '52']) }),
        ),
        jsonResponse(200, { status: 'COMPLETE', results: [] }),
        jsonResponse(204),
        jsonResponse(
          200,
          dealObject('9001', {}, { contacts: block('deal_to_contact', ['52', '53']) }),
        ),
      )

      const deal = await updateDeal('9001', { contactIds: ['52', '53'] })

      expect(deal.contactIds).toEqual(['52', '53'])
      expect(callLines()).toEqual([
        'GET /crm/v3/objects/deals/9001',
        'PUT /crm/v4/objects/deals/9001/associations/default/contacts/53',
        'DELETE /crm/v4/objects/deals/9001/associations/contacts/51',
        'GET /crm/v3/objects/deals/9001',
      ])
    })

    it('removes every company association for an empty companyIds list', async () => {
      respondWith(
        jsonResponse(
          200,
          dealObject('9001', {}, { companies: block('deal_to_company', ['700', '701']) }),
        ),
        jsonResponse(204),
        errorResponse(404, 'OBJECT_NOT_FOUND', 'association not found'),
        jsonResponse(200, dealObject('9001')),
      )

      const deal = await updateDeal('9001', { companyIds: [] })

      expect(deal.companyIds).toEqual([])
      expect(callLines()).toEqual([
        'GET /crm/v3/objects/deals/9001',
        'DELETE /crm/v4/objects/deals/9001/associations/companies/700',
        'DELETE /crm/v4/objects/deals/9001/associations/companies/701',
        'GET /crm/v3/objects/deals/9001',
      ])
    })

    it('patches fields and associations together', async () => {
      respondWith(
        jsonResponse(200, dealObject('9001')),
        jsonResponse(200, dealObject('9001')),
        jsonResponse(200, { status: 'COMPLETE', results: [] }),
        jsonResponse(
          200,
          dealObject(
            '9001',
            { dealstage: 'closedwon' },
            { contacts: block('deal_to_contact', ['51']) },
          ),
        ),
      )

      await updateDeal('9001', { stage: 'closedwon', contactIds: ['51'] })

      expect(callLines()).toEqual([
        'GET /crm/v3/objects/deals/9001',
        'PATCH /crm/v3/objects/deals/9001',
        'PUT /crm/v4/objects/deals/9001/associations/default/contacts/51',
        'GET /crm/v3/objects/deals/9001',
      ])
    })

    it('makes no association calls when the list already matches', async () => {
      respondWith(
        jsonResponse(200, dealObject('9001', {}, { contacts: block('deal_to_contact', ['51']) })),
        jsonResponse(200, dealObject('9001', {}, { contacts: block('deal_to_contact', ['51']) })),
      )

      await updateDeal('9001', { contactIds: ['51'] })

      expect(callLines()).toEqual([
        'GET /crm/v3/objects/deals/9001',
        'GET /crm/v3/objects/deals/9001',
      ])
    })

    it('throws a 404 before changing associations of a missing deal', async () => {
      respondWith(errorResponse(404, 'OBJECT_NOT_FOUND', 'resource not found'))

      await expect(updateDeal('9001', { contactIds: ['51'] })).rejects.toMatchObject({
        status: 404,
      })
      expect(mockFetch).toHaveBeenCalledTimes(1)
    })

    it('returns the current deal for an empty patch, and 404s for a missing one', async () => {
      respondWith(
        jsonResponse(200, dealObject('9001')),
        errorResponse(404, 'OBJECT_NOT_FOUND', 'not found'),
      )

      await expect(updateDeal('9001', {})).resolves.toEqual(proPlan)
      await expect(updateDeal('9002', {})).rejects.toMatchObject({ status: 404 })
      expect(callLines()).toEqual([
        'GET /crm/v3/objects/deals/9001',
        'GET /crm/v3/objects/deals/9002',
      ])
    })

    it.each([
      [
        'an email as the deal id',
        'ada@example.com',
        { stage: 's' },
        /updateDeal id must be a HubSpot record id/,
      ],
      ['a blank name', '9001', { name: '' }, /patch\.name must be a non-empty string/],
      ['a blank stage', '9001', { stage: ' ' }, /patch\.stage must be a non-empty string/],
      ['a bad contact id', '9001', { contactIds: ['51', 'x'] }, /each of contactIds/],
      ['a non-object patch', '9001', null, /needs a patch object/],
    ])('throws a TypeError for %s without calling HubSpot', async (_label, id, patch, message) => {
      const error = await rejectionOf(() => updateDeal(id, patch as never))

      expect(error).toBeInstanceOf(TypeError)
      expect((error as Error).message).toMatch(message)
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('throws when HubSpot rejects an association', async () => {
      respondWith(
        jsonResponse(200, dealObject('9001')),
        errorResponse(400, 'VALIDATION_ERROR', 'contact 999 does not exist'),
      )

      await expect(updateDeal('9001', { contactIds: ['999'] })).rejects.toMatchObject({
        status: 400,
        operation: 'updateDeal',
      })
    })
  })

  describe('listDeals', () => {
    it('reads the object list with associations when no stage is given', async () => {
      respondWith(
        jsonResponse(200, {
          results: [
            dealObject('9001', {}, { contacts: block('deal_to_contact', ['51']) }),
            dealObject('9002', { dealname: 'Team plan' }),
          ],
          paging: { next: { after: '9003' } },
        }),
      )

      const page = await listDeals({ limit: 2 })

      expect(page).toEqual({
        items: [
          { ...proPlan, contactIds: ['51'] },
          { ...proPlan, id: '9002', name: 'Team plan' },
        ],
        nextCursor: '9003',
      })
      expect(callLines()).toEqual(['GET /crm/v3/objects/deals'])
      expect(callAt(0).query).toEqual({ limit: '2', ...READ_QUERY })
    })

    it('passes the cursor and omits nextCursor on the last page', async () => {
      respondWith(jsonResponse(200, { results: [] }))

      await expect(listDeals({ cursor: '9003' })).resolves.toEqual({ items: [] })
      expect(callAt(0).query).toEqual({ limit: '100', after: '9003', ...READ_QUERY })
    })

    it('searches by stage, then batch-reads the associations of the page', async () => {
      respondWith(
        jsonResponse(200, {
          total: 3,
          results: [
            dealObject('9001', { dealstage: 'closedwon' }),
            dealObject('9002', { dealstage: 'closedwon' }),
          ],
          paging: { next: { after: '2' } },
        }),
        jsonResponse(207, {
          status: 'COMPLETE',
          results: [{ from: { id: '9001' }, to: [{ toObjectId: 51, associationTypes: [] }] }],
          numErrors: 1,
          errors: [
            {
              status: 'error',
              category: 'OBJECT_NOT_FOUND',
              message: 'No contacts are associated with deal 9002.',
            },
          ],
        }),
        jsonResponse(200, {
          status: 'COMPLETE',
          results: [
            { from: { id: '9001' }, to: [{ toObjectId: 700, associationTypes: [] }] },
            {
              from: { id: '9002' },
              to: [
                { toObjectId: 700, associationTypes: [] },
                { toObjectId: 701, associationTypes: [] },
              ],
            },
          ],
        }),
      )

      const page = await listDeals({ stage: 'closedwon', cursor: '0', limit: 2 })

      expect(page).toEqual({
        items: [
          { ...proPlan, stage: 'closedwon', contactIds: ['51'], companyIds: ['700'] },
          {
            ...proPlan,
            id: '9002',
            stage: 'closedwon',
            contactIds: [],
            companyIds: ['700', '701'],
          },
        ],
        nextCursor: '2',
      })
      expect(callLines()).toEqual([
        'POST /crm/v3/objects/deals/search',
        'POST /crm/v4/associations/deals/contacts/batch/read',
        'POST /crm/v4/associations/deals/companies/batch/read',
      ])
      expect(callAt(0).body).toEqual({
        filterGroups: [
          { filters: [{ propertyName: 'dealstage', operator: 'EQ', value: 'closedwon' }] },
        ],
        properties: DEAL_PROPS.split(','),
        sorts: [{ propertyName: 'hs_object_id', direction: 'ASCENDING' }],
        limit: 2,
        after: '0',
      })
      expect(callAt(1).body).toEqual({ inputs: [{ id: '9001' }, { id: '9002' }] })
      expect(trackBondFailure).not.toHaveBeenCalled()
    })

    it('makes no association calls for an empty search page', async () => {
      respondWith(jsonResponse(200, { total: 0, results: [] }))

      await expect(listDeals({ stage: 'closedlost' })).resolves.toEqual({ items: [] })
      expect(callLines()).toEqual(['POST /crm/v3/objects/deals/search'])
      expect(callAt(0).body).not.toHaveProperty('after')
    })

    it('completes a paged batch association result through the v4 list', async () => {
      respondWith(
        jsonResponse(200, { results: [dealObject('9001', { dealstage: 'closedwon' })] }),
        jsonResponse(200, {
          results: [
            { from: { id: '9001' }, to: [{ toObjectId: 51 }], paging: { next: { after: 'x' } } },
          ],
        }),
        jsonResponse(200, { results: [] }),
        v4Page([51, 52]),
      )

      const page = await listDeals({ stage: 'closedwon' })

      expect(page.items[0]?.contactIds).toEqual(['51', '52'])
      expect(callLines()).toEqual([
        'POST /crm/v3/objects/deals/search',
        'POST /crm/v4/associations/deals/contacts/batch/read',
        'POST /crm/v4/associations/deals/companies/batch/read',
        'GET /crm/v4/objects/deals/9001/associations/contacts',
      ])
    })

    it('throws a TypeError for an empty stage', async () => {
      await expect(listDeals({ stage: '' })).rejects.toThrow(/listDeals stage .*internal id/)
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('throws when the body is not a deal list', async () => {
      respondWith(jsonResponse(200, { deals: [] }))

      await expect(listDeals()).rejects.toThrow(
        'HubSpot listDeals returned a body that is not a deal list',
      )
    })

    it('throws when the batch association body is unreadable', async () => {
      respondWith(
        jsonResponse(200, { results: [dealObject('9001')] }),
        jsonResponse(200, { status: 'COMPLETE' }),
        jsonResponse(200, { status: 'COMPLETE', results: [] }),
      )

      await expect(listDeals({ stage: 'appointmentscheduled' })).rejects.toThrow(
        'HubSpot listDeals returned a body that is not a batch association read',
      )
    })
  })
})
