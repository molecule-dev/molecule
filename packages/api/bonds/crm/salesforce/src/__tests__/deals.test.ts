/**
 * Tests for the deal operations: Opportunity writes, contact roles, the
 * Account link, reads and paging.
 *
 * @module
 */

import { describe, expect, it, vi } from 'vitest'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

import { trackBondFailure } from '@molecule/api-analytics'

import { createProvider, SalesforceApiError } from '../index.js'
import {
  ACCOUNT_ID,
  API_PATH,
  callAt,
  callLines,
  CONTACT_ID,
  CONTACT_ID_2,
  CONTACT_ID_3,
  created,
  CREATED_AT,
  DEAL_ID,
  DEAL_SELECT,
  jsonResponse,
  mockFetch,
  opportunityRecord,
  queryResult,
  rejectionOf,
  respondWith,
  ROLE_ID,
  ROLE_ID_2,
  sfError,
  soqlAt,
  UPDATED_AT,
  useSalesforceTestEnv,
} from './helpers.js'

const crm = createProvider()

/** The read-back query of the test deal (default options). */
const READ_DEAL = `SELECT ${DEAL_SELECT} FROM Opportunity WHERE Id = '${DEAL_ID}' LIMIT 1`

/** The contact-role query `updateDeal()` runs before replacing roles. */
const READ_ROLES =
  'SELECT Id, (SELECT Id, ContactId FROM OpportunityContactRoles) FROM Opportunity ' +
  `WHERE Id = '${DEAL_ID}' LIMIT 1`

/**
 * Builds an all-success sObject Collections answer.
 * @param ids - One id per record.
 * @returns The response.
 */
const collectionOk = (...ids: string[]): Response =>
  jsonResponse(
    200,
    ids.map((id) => ({ id, success: true, errors: [] })),
  )

/**
 * Builds a Contact id from a number (digits only, so the case suffix is `AAA`).
 * @param n - The number.
 * @returns The 18-character id.
 */
const contactIdOf = (n: number): string => `003${String(n).padStart(12, '0')}AAA`

/**
 * Builds the role query answer of the test deal.
 * @param roles - `[roleId, contactId]` pairs.
 * @returns The response.
 */
const rolesResult = (...roles: Array<[string, string]>): Response =>
  queryResult([
    {
      attributes: { type: 'Opportunity' },
      Id: DEAL_ID,
      OpportunityContactRoles:
        roles.length === 0
          ? null
          : {
              totalSize: roles.length,
              done: true,
              records: roles.map(([roleId, contactId]) => ({ Id: roleId, ContactId: contactId })),
            },
    },
  ])

describe('deals', () => {
  useSalesforceTestEnv()

  describe('createDeal', () => {
    it('creates the opportunity, links its contacts and reads it back', async () => {
      respondWith(
        created(DEAL_ID),
        collectionOk(ROLE_ID, ROLE_ID_2),
        queryResult([
          opportunityRecord(DEAL_ID, { StageName: 'Closed Won', AccountId: ACCOUNT_ID }, [
            CONTACT_ID,
            CONTACT_ID_2,
          ]),
        ]),
      )

      const deal = await crm.createDeal({
        name: 'Pro plan',
        stage: 'Closed Won',
        amount: 1200,
        closeDate: '2026-12-31',
        contactIds: [CONTACT_ID, '003A0000006Vm9r', CONTACT_ID_2],
        companyIds: [ACCOUNT_ID],
      })

      expect(callLines()).toEqual([
        'POST /sobjects/Opportunity',
        'POST /composite/sobjects',
        'GET /query',
      ])
      expect(callAt(0).body).toEqual({
        Name: 'Pro plan',
        StageName: 'Closed Won',
        Amount: 1200,
        CloseDate: '2026-12-31',
        AccountId: ACCOUNT_ID,
      })
      expect(callAt(1).body).toEqual({
        allOrNone: true,
        records: [CONTACT_ID, CONTACT_ID_2].map((contactId) => ({
          attributes: { type: 'OpportunityContactRole' },
          OpportunityId: DEAL_ID,
          ContactId: contactId,
        })),
      })
      expect(soqlAt(2)).toBe(READ_DEAL)
      expect(deal).toEqual({
        id: DEAL_ID,
        name: 'Pro plan',
        stage: 'Closed Won',
        amount: 1200,
        closeDate: '2026-12-31',
        contactIds: [CONTACT_ID, CONTACT_ID_2],
        companyIds: [ACCOUNT_ID],
        createdAt: CREATED_AT,
        updatedAt: UPDATED_AT,
      })
    })

    it("sends today's date (UTC) when closeDate is omitted, and skips roles without contacts", async () => {
      vi.useFakeTimers({ now: new Date('2026-12-17T23:30:00Z'), toFake: ['Date'] })
      respondWith(created(DEAL_ID), queryResult([opportunityRecord(DEAL_ID)]))

      const deal = await crm.createDeal({ name: 'Pro plan', stage: 'Prospecting' })

      expect(callLines()).toEqual(['POST /sobjects/Opportunity', 'GET /query'])
      expect(callAt(0).body).toEqual({
        Name: 'Pro plan',
        StageName: 'Prospecting',
        CloseDate: '2026-12-17',
      })
      expect(deal.contactIds).toEqual([])
      expect(deal.companyIds).toEqual([])
    })

    it('keeps the calendar date of a full timestamp', async () => {
      respondWith(created(DEAL_ID), queryResult([opportunityRecord(DEAL_ID)]))

      await crm.createDeal({ name: 'n', stage: 's', closeDate: '2026-12-31T23:00:00-05:00' })

      expect(callAt(0).body).toMatchObject({ CloseDate: '2026-12-31' })
    })

    it.each([
      ['a day-first date', '31/12/2026'],
      ['an impossible date', '2026-02-30'],
      ['a number', 20261231],
    ])('throws a TypeError for %s as closeDate', async (_label, closeDate) => {
      await expect(
        crm.createDeal({ name: 'n', stage: 's', closeDate: closeDate as never }),
      ).rejects.toThrow(/closeDate must be an ISO 8601 date such as '2026-12-31'/)
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it.each([
      ['no name', { stage: 's' }, /input\.name: Salesforce requires the opportunity's Name/],
      ['a blank stage', { name: 'n', stage: ' ' }, /input\.stage: .*StageName/],
      ['no input', undefined, /createDeal needs the deal fields/],
    ])('throws a TypeError for %s before any request', async (_label, input, message) => {
      await expect(crm.createDeal(input as never)).rejects.toThrow(message)
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it.each([
      [
        'two companies',
        { companyIds: [ACCOUNT_ID, '001000000000002AAA'] },
        /at most one Account \(its AccountId\)/,
      ],
      [
        'a contact id as a company',
        { companyIds: [CONTACT_ID] },
        /companyIds entry must be a Salesforce Account id/,
      ],
      ['an email as a contact id', { contactIds: ['ada@example.com'] }, /looks like an email/],
      ['contactIds that are not a list', { contactIds: CONTACT_ID }, /contactIds must be an array/],
      [
        'currency without a fieldMap entry',
        { currency: 'USD' },
        /no standard deal field for 'currency'.*'CurrencyIsoCode' in a multi-currency org/,
      ],
      [
        'pipeline without a fieldMap entry',
        { pipeline: 'default' },
        /no standard deal field for 'pipeline'.*'RecordTypeId'/,
      ],
    ])('throws a TypeError for %s before any request', async (_label, extra, message) => {
      await expect(crm.createDeal({ name: 'n', stage: 's', ...(extra as object) })).rejects.toThrow(
        message,
      )
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('writes and reads pipeline / currency through mapped fields, plus custom fields', async () => {
      const mapped = createProvider({
        fieldMap: { pipeline: 'RecordTypeId', currency: 'CurrencyIsoCode' },
        dealFields: ['Probability'],
      })
      respondWith(
        created(DEAL_ID),
        queryResult([
          opportunityRecord(DEAL_ID, {
            RecordTypeId: '012000000000001AAA',
            CurrencyIsoCode: 'EUR',
            Probability: 10,
            Seats__c: 5,
          }),
        ]),
      )

      const deal = await mapped.createDeal({
        name: 'n',
        stage: 'Prospecting',
        pipeline: '012000000000001AAA',
        currency: 'EUR',
        closeDate: '2026-12-31',
        properties: { Seats__c: 5 },
      })

      expect(callAt(0).body).toEqual({
        Seats__c: 5,
        Name: 'n',
        StageName: 'Prospecting',
        CloseDate: '2026-12-31',
        RecordTypeId: '012000000000001AAA',
        CurrencyIsoCode: 'EUR',
      })
      expect(soqlAt(1)).toBe(
        'SELECT Id, CreatedDate, LastModifiedDate, Name, StageName, Amount, CloseDate, AccountId, ' +
          'RecordTypeId, CurrencyIsoCode, Probability, Seats__c, ' +
          `(SELECT ContactId FROM OpportunityContactRoles) FROM Opportunity WHERE Id = '${DEAL_ID}' LIMIT 1`,
      )
      expect(deal).toMatchObject({
        pipeline: '012000000000001AAA',
        currency: 'EUR',
        properties: { Probability: 10, Seats__c: 5 },
      })
    })

    it('links more than 200 contacts in batches of 200', async () => {
      const contactIds = Array.from({ length: 201 }, (_, index) => contactIdOf(index + 1))
      respondWith(
        created(DEAL_ID),
        collectionOk(...contactIds.slice(0, 200).map(() => ROLE_ID)),
        collectionOk(ROLE_ID_2),
        queryResult([opportunityRecord(DEAL_ID)]),
      )

      await crm.createDeal({ name: 'n', stage: 's', contactIds })

      expect(callLines()).toEqual([
        'POST /sobjects/Opportunity',
        'POST /composite/sobjects',
        'POST /composite/sobjects',
        'GET /query',
      ])
      expect((callAt(1).body as { records: unknown[] }).records).toHaveLength(200)
      expect((callAt(2).body as { records: unknown[] }).records).toHaveLength(1)
    })

    it('deletes the new opportunity again when linking its contacts fails', async () => {
      respondWith(
        created(DEAL_ID),
        jsonResponse(200, [
          {
            success: false,
            errors: [
              {
                statusCode: 'ALL_OR_NONE_OPERATION_ROLLED_BACK',
                message: 'rolled back',
                fields: [],
              },
            ],
          },
          {
            success: false,
            errors: [
              {
                statusCode: 'ENTITY_IS_DELETED',
                message: 'entity is deleted',
                fields: ['ContactId'],
              },
            ],
          },
        ]),
        jsonResponse(204),
      )

      const error = await rejectionOf(() =>
        crm.createDeal({ name: 'n', stage: 's', contactIds: [CONTACT_ID, CONTACT_ID_2] }),
      )

      expect(callLines()).toEqual([
        'POST /sobjects/Opportunity',
        'POST /composite/sobjects',
        `DELETE /sobjects/Opportunity/${DEAL_ID}`,
      ])
      expect(error).toBeInstanceOf(SalesforceApiError)
      expect(error).toMatchObject({
        operation: 'createDeal',
        errorCode: 'ENTITY_IS_DELETED',
        fields: ['ContactId'],
      })
      expect((error as Error).message).toBe(
        'Salesforce createDeal failed to update contact roles (ENTITY_IS_DELETED): entity is deleted',
      )
      expect(trackBondFailure).toHaveBeenCalledWith(
        expect.objectContaining({
          error: { name: 'SalesforceCollectionError' },
          detail: 'ENTITY_IS_DELETED',
        }),
      )
    })

    it('still throws the original failure when the rollback fails too', async () => {
      respondWith(
        created(DEAL_ID),
        sfError(400, 'INVALID_CROSS_REFERENCE_KEY', 'invalid cross reference id'),
        sfError(500, 'UNKNOWN_EXCEPTION', 'boom'),
      )

      await expect(
        crm.createDeal({ name: 'n', stage: 's', contactIds: [CONTACT_ID] }),
      ).rejects.toMatchObject({ status: 400, errorCode: 'INVALID_CROSS_REFERENCE_KEY' })
      expect(callLines()[2]).toBe(`DELETE /sobjects/Opportunity/${DEAL_ID}`)
    })

    it('throws a rejected create without touching contact roles', async () => {
      respondWith(
        sfError(400, 'REQUIRED_FIELD_MISSING', 'Required fields are missing: [Type]', ['Type']),
      )

      await expect(
        crm.createDeal({ name: 'n', stage: 's', contactIds: [CONTACT_ID] }),
      ).rejects.toMatchObject({ errorCode: 'REQUIRED_FIELD_MISSING', fields: ['Type'] })
      expect(mockFetch).toHaveBeenCalledTimes(1)
    })

    it('throws when a collection answer does not match the records sent', async () => {
      respondWith(created(DEAL_ID), jsonResponse(200, []), jsonResponse(204))

      await expect(
        crm.createDeal({ name: 'n', stage: 's', contactIds: [CONTACT_ID] }),
      ).rejects.toThrow(
        'Salesforce createDeal returned a body that is not an sObject Collections result',
      )
    })
  })

  describe('updateDeal', () => {
    it('updates only the given fields and reads the deal back', async () => {
      respondWith(
        jsonResponse(204),
        queryResult([opportunityRecord(DEAL_ID, { StageName: 'Closed Won' }, [CONTACT_ID])]),
      )

      const deal = await crm.updateDeal(DEAL_ID, { stage: 'Closed Won' })

      expect(callLines()).toEqual([`PATCH /sobjects/Opportunity/${DEAL_ID}`, 'GET /query'])
      expect(callAt(0).body).toEqual({ StageName: 'Closed Won' })
      expect(soqlAt(1)).toBe(READ_DEAL)
      expect(deal).toMatchObject({ stage: 'Closed Won', contactIds: [CONTACT_ID] })
    })

    it('replaces the contact roles: adds the missing, then removes the rest', async () => {
      respondWith(
        rolesResult([ROLE_ID, CONTACT_ID], [ROLE_ID_2, CONTACT_ID_2]),
        collectionOk('00K000000000003EAA'),
        collectionOk(ROLE_ID),
        queryResult([opportunityRecord(DEAL_ID, {}, [CONTACT_ID_2, CONTACT_ID_3])]),
      )

      const deal = await crm.updateDeal(DEAL_ID, { contactIds: [CONTACT_ID_2, CONTACT_ID_3] })

      expect(callLines()).toEqual([
        'GET /query',
        'POST /composite/sobjects',
        'DELETE /composite/sobjects',
        'GET /query',
      ])
      expect(soqlAt(0)).toBe(READ_ROLES)
      expect(callAt(1).body).toEqual({
        allOrNone: true,
        records: [
          {
            attributes: { type: 'OpportunityContactRole' },
            OpportunityId: DEAL_ID,
            ContactId: CONTACT_ID_3,
          },
        ],
      })
      expect(callAt(2).query).toEqual({ ids: ROLE_ID, allOrNone: 'false' })
      expect(deal.contactIds).toEqual([CONTACT_ID_2, CONTACT_ID_3])
    })

    it('removes every contact role for an empty list, and clears the Account', async () => {
      respondWith(
        jsonResponse(204),
        rolesResult([ROLE_ID, CONTACT_ID], [ROLE_ID_2, CONTACT_ID]),
        collectionOk(ROLE_ID, ROLE_ID_2),
        queryResult([opportunityRecord(DEAL_ID)]),
      )

      const deal = await crm.updateDeal(DEAL_ID, { contactIds: [], companyIds: [] })

      expect(callLines()).toEqual([
        `PATCH /sobjects/Opportunity/${DEAL_ID}`,
        'GET /query',
        'DELETE /composite/sobjects',
        'GET /query',
      ])
      expect(callAt(0).body).toEqual({ AccountId: null })
      expect(callAt(2).query).toEqual({ ids: `${ROLE_ID},${ROLE_ID_2}`, allOrNone: 'false' })
      expect(deal).toMatchObject({ contactIds: [], companyIds: [] })
    })

    it('changes nothing when the roles already match', async () => {
      respondWith(
        rolesResult([ROLE_ID, CONTACT_ID]),
        queryResult([opportunityRecord(DEAL_ID, {}, [CONTACT_ID])]),
      )

      await crm.updateDeal(DEAL_ID, { contactIds: ['003A0000006Vm9r'] })

      expect(callLines()).toEqual(['GET /query', 'GET /query'])
    })

    it('treats a role deleted meanwhile as removed', async () => {
      respondWith(
        rolesResult([ROLE_ID, CONTACT_ID]),
        jsonResponse(200, [
          {
            success: false,
            errors: [{ statusCode: 'ENTITY_IS_DELETED', message: 'gone', fields: [] }],
          },
        ]),
        queryResult([opportunityRecord(DEAL_ID)]),
      )

      await expect(crm.updateDeal(DEAL_ID, { contactIds: [] })).resolves.toMatchObject({
        contactIds: [],
      })
      expect(trackBondFailure).not.toHaveBeenCalled()
    })

    it('throws when a role cannot be removed', async () => {
      respondWith(
        rolesResult([ROLE_ID, CONTACT_ID]),
        jsonResponse(200, [
          {
            success: false,
            errors: [
              { statusCode: 'INSUFFICIENT_ACCESS_OR_READONLY', message: 'no access', fields: [] },
            ],
          },
        ]),
      )

      await expect(crm.updateDeal(DEAL_ID, { contactIds: [] })).rejects.toMatchObject({
        operation: 'updateDeal',
        errorCode: 'INSUFFICIENT_ACCESS_OR_READONLY',
      })
    })

    it('throws when no opportunity has the id (contact roles only)', async () => {
      respondWith(queryResult([]))

      const error = await rejectionOf(() => crm.updateDeal(DEAL_ID, { contactIds: [CONTACT_ID] }))

      expect(error).toBeInstanceOf(SalesforceApiError)
      expect(error).toMatchObject({ status: 404, errorCode: 'NOT_FOUND', operation: 'updateDeal' })
      expect((error as Error).message).toBe(`Salesforce has no opportunity ${DEAL_ID}`)
      expect(trackBondFailure).toHaveBeenCalledWith(
        expect.objectContaining({ error: { name: 'SalesforceDealNotFound' } }),
      )
      expect(mockFetch).toHaveBeenCalledTimes(1)
    })

    it('throws when no opportunity has the id (empty patch)', async () => {
      respondWith(queryResult([]))
      await expect(crm.updateDeal(DEAL_ID, {})).rejects.toMatchObject({ errorCode: 'NOT_FOUND' })
    })

    it("throws Salesforce's 404 when the patched opportunity does not exist", async () => {
      respondWith(sfError(404, 'NOT_FOUND', 'The requested resource does not exist'))

      await expect(crm.updateDeal(DEAL_ID, { amount: 5 })).rejects.toMatchObject({
        status: 404,
        errorCode: 'NOT_FOUND',
      })
      expect(mockFetch).toHaveBeenCalledTimes(1)
    })

    it('throws a TypeError for an id that is not an Opportunity id', async () => {
      await expect(crm.updateDeal(CONTACT_ID, { stage: 'x' })).rejects.toThrow(
        /updateDeal id must be a Salesforce Opportunity id/,
      )
      await expect(crm.updateDeal(DEAL_ID, null as never)).rejects.toThrow(
        'updateDeal needs a patch object',
      )
      expect(mockFetch).not.toHaveBeenCalled()
    })
  })

  describe('getDeal', () => {
    it('reads a deal with its de-duplicated contact roles', async () => {
      respondWith(
        queryResult([
          opportunityRecord(DEAL_ID, { Amount: null, AccountId: ACCOUNT_ID }, [
            CONTACT_ID,
            CONTACT_ID,
            CONTACT_ID_2,
          ]),
        ]),
      )

      const deal = await crm.getDeal('006000000000001')

      expect(soqlAt(0)).toBe(READ_DEAL)
      expect(deal).toEqual({
        id: DEAL_ID,
        name: 'Pro plan',
        stage: 'Prospecting',
        closeDate: '2026-12-31',
        contactIds: [CONTACT_ID, CONTACT_ID_2],
        companyIds: [ACCOUNT_ID],
        createdAt: CREATED_AT,
        updatedAt: UPDATED_AT,
      })
    })

    it('follows the nextRecordsUrl of a large contact-role subquery', async () => {
      const next = `${API_PATH}/query/01gD0000002HU6KIAW-200`
      respondWith(
        queryResult([
          opportunityRecord(DEAL_ID, {
            OpportunityContactRoles: {
              totalSize: 2,
              done: false,
              nextRecordsUrl: next,
              records: [{ ContactId: CONTACT_ID }],
            },
          }),
        ]),
        queryResult([{ ContactId: CONTACT_ID_2 }]),
      )

      const deal = await crm.getDeal(DEAL_ID)

      expect(callLines()).toEqual(['GET /query', 'GET /query/01gD0000002HU6KIAW-200'])
      expect(callAt(1).url.origin).toBe('https://acme.my.salesforce.com')
      expect(deal?.contactIds).toEqual([CONTACT_ID, CONTACT_ID_2])
    })

    it('refuses a nextRecordsUrl that is not a query locator, without following it', async () => {
      respondWith(
        queryResult([
          opportunityRecord(DEAL_ID, {
            OpportunityContactRoles: {
              totalSize: 2,
              done: false,
              nextRecordsUrl: 'https://evil.example.com/steal',
              records: [],
            },
          }),
        ]),
      )

      await expect(crm.getDeal(DEAL_ID)).rejects.toThrow(
        'Salesforce getDeal returned a body that is not a SOQL query result with a valid nextRecordsUrl',
      )
      expect(mockFetch).toHaveBeenCalledTimes(1)
    })

    it('resolves null when no opportunity has the id', async () => {
      respondWith(queryResult([]))
      await expect(crm.getDeal(DEAL_ID)).resolves.toBeNull()
    })

    it.each([
      ['a Contact id', CONTACT_ID],
      ['an injection attempt', "006' OR Id != '"],
      ['an email', 'ada@example.com'],
    ])('resolves null for %s without a request', async (_label, id) => {
      await expect(crm.getDeal(id)).resolves.toBeNull()
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('throws when the record is not an Opportunity', async () => {
      respondWith(queryResult([{ Id: CONTACT_ID }]))
      await expect(crm.getDeal(DEAL_ID)).rejects.toThrow(
        'Salesforce getDeal returned a body that is not an Opportunity record',
      )
    })
  })

  describe('listDeals', () => {
    it('lists deals in one stage, with the cursor of the next page', async () => {
      respondWith(
        queryResult([
          opportunityRecord(DEAL_ID, {}, [CONTACT_ID]),
          opportunityRecord('006000000000002AAA'),
        ]),
      )

      const page = await crm.listDeals({ stage: 'Closed Won', limit: 1 })

      expect(soqlAt(0)).toBe(
        `SELECT ${DEAL_SELECT} FROM Opportunity WHERE StageName = 'Closed Won' ORDER BY Id ASC LIMIT 2`,
      )
      expect(page.items).toHaveLength(1)
      expect(page.items[0]).toMatchObject({ id: DEAL_ID, contactIds: [CONTACT_ID] })
      expect(page.nextCursor).toBe(DEAL_ID)
    })

    it('combines the stage and the cursor', async () => {
      respondWith(queryResult([]))

      const page = await crm.listDeals({ stage: 'Closed Won', cursor: DEAL_ID })

      expect(soqlAt(0)).toBe(
        `SELECT ${DEAL_SELECT} FROM Opportunity WHERE StageName = 'Closed Won' AND ` +
          `Id > '${DEAL_ID}' ORDER BY Id ASC LIMIT 101`,
      )
      expect(page).toEqual({ items: [] })
    })

    it('lists every stage without a filter', async () => {
      respondWith(queryResult([]))
      await crm.listDeals()
      expect(soqlAt(0)).toBe(`SELECT ${DEAL_SELECT} FROM Opportunity ORDER BY Id ASC LIMIT 101`)
    })

    it('keeps a stage injection attempt inside the string literal', async () => {
      respondWith(queryResult([]))

      await crm.listDeals({ stage: "x' OR StageName != 'y" })

      expect(soqlAt(0)).toContain("WHERE StageName = 'x\\' OR StageName != \\'y' ORDER BY")
    })

    it('throws a TypeError for a stage with a control character or a non-string stage', async () => {
      await expect(crm.listDeals({ stage: 'Won\n' })).rejects.toThrow(/control character/)
      await expect(crm.listDeals({ stage: 5 as never })).rejects.toThrow(/must be a string/)
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('throws a TypeError for a cursor of another list', async () => {
      await expect(crm.listDeals({ cursor: CONTACT_ID })).rejects.toThrow(
        'cursor must be the nextCursor string of the previous listDeals page',
      )
      expect(mockFetch).not.toHaveBeenCalled()
    })
  })
})
