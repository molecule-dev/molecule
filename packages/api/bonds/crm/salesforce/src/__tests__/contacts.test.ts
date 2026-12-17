/**
 * Tests for the contact operations: SOQL lookups, upsert by email, reads,
 * deletes and paging.
 *
 * @module
 */

import { describe, expect, it, vi } from 'vitest'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

import { trackBondFailure } from '@molecule/api-analytics'

import { createProvider, SALESFORCE_LAST_NAME_PLACEHOLDER, SalesforceApiError } from '../index.js'
import {
  callAt,
  callLines,
  CONTACT_ID,
  CONTACT_ID_2,
  CONTACT_SELECT,
  contactRecord,
  created,
  CREATED_AT,
  DEAL_ID,
  jsonResponse,
  mockFetch,
  queryResult,
  rejectionOf,
  respondWith,
  sfError,
  soqlAt,
  UPDATED_AT,
  useSalesforceTestEnv,
} from './helpers.js'

const crm = createProvider()

const BY_EMAIL =
  "SELECT Id FROM Contact WHERE Email = 'ada@example.com' ORDER BY CreatedDate ASC, Id ASC LIMIT 1"

/**
 * The read-back query of a contact by id.
 * @param select - The SELECT list.
 * @param id - The contact id.
 * @returns The SOQL.
 */
const readBack = (select: string, id = CONTACT_ID): string =>
  `SELECT ${select} FROM Contact WHERE Id = '${id}' ORDER BY CreatedDate ASC, Id ASC LIMIT 1`

describe('contacts', () => {
  useSalesforceTestEnv()

  describe('upsertContact', () => {
    it('creates a contact when none has the email, with a placeholder last name', async () => {
      respondWith(
        queryResult([]),
        created(CONTACT_ID),
        queryResult([contactRecord(CONTACT_ID, { LastName: SALESFORCE_LAST_NAME_PLACEHOLDER })]),
      )

      const contact = await crm.upsertContact({ email: '  Ada@Example.COM ', firstName: 'Ada' })

      expect(callLines()).toEqual(['GET /query', 'POST /sobjects/Contact', 'GET /query'])
      expect(soqlAt(0)).toBe(BY_EMAIL)
      expect(callAt(1).body).toEqual({
        LastName: '[not provided]',
        Email: 'ada@example.com',
        FirstName: 'Ada',
      })
      expect(soqlAt(2)).toBe(readBack(CONTACT_SELECT))
      expect(contact).toEqual({
        id: CONTACT_ID,
        email: 'ada@example.com',
        firstName: 'Ada',
        createdAt: CREATED_AT,
        updatedAt: UPDATED_AT,
      })
    })

    it('updates the oldest contact with the email, writing only the given fields', async () => {
      respondWith(
        queryResult([{ attributes: { type: 'Contact' }, Id: CONTACT_ID }]),
        jsonResponse(204),
        queryResult([contactRecord(CONTACT_ID, { Phone: '+14155550100' })]),
      )

      const contact = await crm.upsertContact({
        email: 'ada@example.com',
        lastName: 'Lovelace',
        phone: '+14155550100',
      })

      expect(callLines()).toEqual([
        'GET /query',
        `PATCH /sobjects/Contact/${CONTACT_ID}`,
        'GET /query',
      ])
      expect(callAt(1).body).toEqual({
        Email: 'ada@example.com',
        LastName: 'Lovelace',
        Phone: '+14155550100',
      })
      expect(contact).toMatchObject({ id: CONTACT_ID, lastName: 'Lovelace', phone: '+14155550100' })
    })

    it('does not send the placeholder when the caller gives the last name in properties', async () => {
      respondWith(queryResult([]), created(CONTACT_ID), queryResult([contactRecord(CONTACT_ID)]))

      await crm.upsertContact({ email: 'ada@example.com', properties: { lastname: 'Lovelace' } })

      expect(callAt(1).body).toEqual({ lastname: 'Lovelace', Email: 'ada@example.com' })
    })

    it('creates the contact when the matched one was deleted before the update', async () => {
      respondWith(
        queryResult([{ Id: CONTACT_ID }]),
        sfError(404, 'ENTITY_IS_DELETED', 'entity is deleted'),
        created(CONTACT_ID_2),
        queryResult([contactRecord(CONTACT_ID_2)]),
      )

      const contact = await crm.upsertContact({ email: 'ada@example.com' })

      expect(callLines()).toEqual([
        'GET /query',
        `PATCH /sobjects/Contact/${CONTACT_ID}`,
        'POST /sobjects/Contact',
        'GET /query',
      ])
      expect(contact.id).toBe(CONTACT_ID_2)
    })

    it('updates the existing contact when a duplicate rule blocks the create', async () => {
      respondWith(
        queryResult([]),
        sfError(400, 'DUPLICATES_DETECTED', 'Use one of these records?'),
        queryResult([{ Id: CONTACT_ID }]),
        jsonResponse(204),
        queryResult([contactRecord(CONTACT_ID)]),
      )

      const contact = await crm.upsertContact({ email: 'ada@example.com', firstName: 'Ada' })

      expect(callLines()).toEqual([
        'GET /query',
        'POST /sobjects/Contact',
        'GET /query',
        `PATCH /sobjects/Contact/${CONTACT_ID}`,
        'GET /query',
      ])
      expect(callAt(3).body).toEqual({ Email: 'ada@example.com', FirstName: 'Ada' })
      expect(contact.id).toBe(CONTACT_ID)
      expect(trackBondFailure).not.toHaveBeenCalled()
    })

    it('throws the duplicate error when the rule matched a contact with another email', async () => {
      respondWith(
        queryResult([]),
        sfError(400, 'DUPLICATES_DETECTED', 'Use one of these records?'),
        queryResult([]),
      )

      await expect(crm.upsertContact({ email: 'ada@example.com' })).rejects.toMatchObject({
        status: 400,
        errorCode: 'DUPLICATES_DETECTED',
        operation: 'upsertContact',
      })
      expect(trackBondFailure).toHaveBeenCalledWith(
        expect.objectContaining({
          error: { name: 'SalesforceHttp400' },
          detail: 'DUPLICATES_DETECTED',
        }),
      )
    })

    it('throws any other rejected create without a second lookup', async () => {
      respondWith(
        queryResult([]),
        sfError(400, 'FIELD_CUSTOM_VALIDATION_EXCEPTION', 'Phone is required', ['Phone']),
      )

      const error = await rejectionOf(() => crm.upsertContact({ email: 'ada@example.com' }))

      expect(error).toBeInstanceOf(SalesforceApiError)
      expect(error).toMatchObject({
        errorCode: 'FIELD_CUSTOM_VALIDATION_EXCEPTION',
        fields: ['Phone'],
      })
      expect(mockFetch).toHaveBeenCalledTimes(2)
    })

    it('escapes a quote in the email so it cannot change the query', async () => {
      respondWith(queryResult([]), created(CONTACT_ID), queryResult([contactRecord(CONTACT_ID)]))

      await crm.upsertContact({ email: "o'brien@example.com" })

      expect(soqlAt(0)).toBe(
        "SELECT Id FROM Contact WHERE Email = 'o\\'brien@example.com' ORDER BY CreatedDate ASC, Id ASC LIMIT 1",
      )
    })

    it.each([
      ['no input', undefined],
      ['no email', { firstName: 'Ada' }],
      ['a blank email', { email: '   ' }],
      ['a non-string email', { email: 42 }],
    ])('throws a TypeError for %s before any request', async (_label, input) => {
      await expect(crm.upsertContact(input as never)).rejects.toThrow(
        /upsertContact needs input\.email/,
      )
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('rejects an email with a control character before any request', async () => {
      await expect(
        crm.upsertContact({ email: "ada@example.com\n' OR Email != '" }),
      ).rejects.toThrow(/control character/)
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('throws for company / lifecycleStage without a fieldMap entry, before any request', async () => {
      await expect(
        crm.upsertContact({ email: 'ada@example.com', company: 'Acme' }),
      ).rejects.toThrow(
        /no standard contact field for 'company': pass createProvider\(\{ fieldMap: \{ company: '<Field API name>' \} \}\).*AccountId/,
      )
      await expect(
        crm.upsertContact({ email: 'ada@example.com', lifecycleStage: 'lead' }),
      ).rejects.toThrow(/fieldMap: \{ lifecycleStage:/)
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('writes and reads company / lifecycleStage through mapped fields', async () => {
      const mapped = createProvider({
        fieldMap: { company: 'Company__c', lifecycleStage: 'Lifecycle_Stage__c' },
      })
      respondWith(
        queryResult([]),
        created(CONTACT_ID),
        queryResult([
          contactRecord(CONTACT_ID, { Company__c: 'Acme', Lifecycle_Stage__c: 'lead' }),
        ]),
      )

      const contact = await mapped.upsertContact({
        email: 'ada@example.com',
        lastName: 'Lovelace',
        company: 'Acme',
        lifecycleStage: 'lead',
      })

      expect(callAt(1).body).toEqual({
        Email: 'ada@example.com',
        LastName: 'Lovelace',
        Company__c: 'Acme',
        Lifecycle_Stage__c: 'lead',
      })
      expect(soqlAt(2)).toBe(
        readBack(
          'Id, CreatedDate, LastModifiedDate, Email, FirstName, LastName, Phone, Company__c, ' +
            'Lifecycle_Stage__c',
        ),
      )
      expect(contact).toMatchObject({ company: 'Acme', lifecycleStage: 'lead' })
      expect(contact.properties).toBeUndefined()
    })

    it('writes custom properties as JSON values and reads them back', async () => {
      respondWith(
        queryResult([]),
        created(CONTACT_ID),
        queryResult([
          contactRecord(CONTACT_ID, {
            Plan_Tier__c: 'pro',
            Seats__c: 5,
            Vip__c: true,
            Title: null,
          }),
        ]),
      )

      const contact = await crm.upsertContact({
        email: 'ada@example.com',
        properties: { Plan_Tier__c: 'pro', seats__c: 5, Vip__c: true, Title: null },
      })

      expect(callAt(1).body).toEqual({
        LastName: '[not provided]',
        Plan_Tier__c: 'pro',
        seats__c: 5,
        Vip__c: true,
        Title: null,
        Email: 'ada@example.com',
      })
      expect(soqlAt(2)).toBe(readBack(`${CONTACT_SELECT}, Plan_Tier__c, seats__c, Vip__c, Title`))
      expect(contact.properties).toEqual({
        Plan_Tier__c: 'pro',
        Seats__c: 5,
        Vip__c: true,
        Title: null,
      })
    })

    it('lets a typed field win over the same field in properties', async () => {
      respondWith(queryResult([]), created(CONTACT_ID), queryResult([contactRecord(CONTACT_ID)]))

      await crm.upsertContact({
        email: 'ada@example.com',
        firstName: 'Ada',
        properties: { firstname: 'Overridden', email: 'other@example.com' },
      })

      expect(callAt(1).body).toEqual({
        LastName: '[not provided]',
        Email: 'ada@example.com',
        FirstName: 'Ada',
      })
    })

    it.each([
      [
        'a key that is not a field name',
        { 'Name, Id': 'x' },
        /properties key must be a Salesforce field API name/,
      ],
      ['a relationship path', { 'Account.Name': 'x' }, /properties key/],
      ['the same field twice', { Title: 'a', title: 'b' }, /names the field 'title' twice/],
      ['a non-finite number', { Seats__c: Number.NaN }, /must be a finite number/],
      ['an object value', { Meta__c: { a: 1 } }, /must be a string, number, boolean or null/],
    ])('throws for %s before any request', async (_label, properties, message) => {
      await expect(
        crm.upsertContact({ email: 'ada@example.com', properties: properties as never }),
      ).rejects.toThrow(message)
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('throws when the written contact cannot be read back', async () => {
      respondWith(queryResult([]), created(CONTACT_ID), queryResult([]))

      await expect(crm.upsertContact({ email: 'ada@example.com' })).rejects.toMatchObject({
        name: 'SalesforceApiError',
        errorCode: 'NOT_FOUND',
        message: `Salesforce contact ${CONTACT_ID} was written but could not be read back`,
      })
    })

    it('throws when the create answer carries no Contact id', async () => {
      respondWith(queryResult([]), jsonResponse(201, { id: DEAL_ID, success: true, errors: [] }))

      await expect(crm.upsertContact({ email: 'ada@example.com' })).rejects.toThrow(
        'Salesforce upsertContact returned a body that is not a created Contact',
      )
    })
  })

  describe('getContact', () => {
    it('reads a contact by id, canonicalizing a 15-character id', async () => {
      respondWith(
        queryResult([
          contactRecord(CONTACT_ID, {
            Phone: '+14155550100',
            Account: { attributes: { type: 'Account' }, Name: 'Analytical Engines' },
          }),
        ]),
      )

      const contact = await crm.getContact('003A0000006Vm9r')

      expect(soqlAt(0)).toBe(readBack(CONTACT_SELECT))
      expect(contact).toEqual({
        id: CONTACT_ID,
        email: 'ada@example.com',
        firstName: 'Ada',
        lastName: 'Lovelace',
        phone: '+14155550100',
        company: 'Analytical Engines',
        createdAt: CREATED_AT,
        updatedAt: UPDATED_AT,
      })
    })

    it('resolves null when no contact has the id', async () => {
      respondWith(queryResult([]))
      await expect(crm.getContact(CONTACT_ID)).resolves.toBeNull()
    })

    it.each([
      ['an email', 'ada@example.com'],
      ['an Opportunity id', DEAL_ID],
      ['an injection attempt', "003000000000001' OR Id != '"],
      ['an empty string', ''],
    ])('resolves null for %s without a request', async (_label, id) => {
      await expect(crm.getContact(id)).resolves.toBeNull()
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('reads listed contactFields into properties, leaving relationship objects out', async () => {
      const withFields = createProvider({ contactFields: ['Title', 'MailingAddress'] })
      respondWith(
        queryResult([
          contactRecord(CONTACT_ID, {
            Title: 'CTO',
            MailingAddress: { city: 'London' },
          }),
        ]),
      )

      const contact = await withFields.getContact(CONTACT_ID)

      expect(soqlAt(0)).toBe(readBack(`${CONTACT_SELECT}, Title, MailingAddress`))
      expect(contact?.properties).toEqual({ Title: 'CTO' })
    })

    it('throws when Salesforce answers with something other than a query result', async () => {
      respondWith(jsonResponse(200, { unexpected: true }))

      await expect(crm.getContact(CONTACT_ID)).rejects.toThrow(
        'Salesforce getContact returned a body that is not a SOQL query result',
      )
    })
  })

  describe('findContactByEmail', () => {
    it('reads the oldest contact with the email, case-insensitively', async () => {
      respondWith(queryResult([contactRecord(CONTACT_ID)]))

      const contact = await crm.findContactByEmail(' ADA@example.com ')

      expect(soqlAt(0)).toBe(
        `SELECT ${CONTACT_SELECT} FROM Contact WHERE Email = 'ada@example.com' ORDER BY CreatedDate ASC, Id ASC LIMIT 1`,
      )
      expect(contact?.id).toBe(CONTACT_ID)
    })

    it('resolves null when none has the email', async () => {
      respondWith(queryResult([]))
      await expect(crm.findContactByEmail('nobody@example.com')).resolves.toBeNull()
    })

    it('resolves null for a blank email without a request', async () => {
      await expect(crm.findContactByEmail('  ')).resolves.toBeNull()
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('keeps an injection attempt inside the string literal', async () => {
      respondWith(queryResult([]))

      await crm.findContactByEmail("x' OR Email != 'y")

      expect(soqlAt(0)).toContain("WHERE Email = 'x\\' or email != \\'y' ORDER BY")
    })

    it('throws a TypeError for a control character or a non-string', async () => {
      await expect(crm.findContactByEmail('ada@example.com\r\nOR')).rejects.toThrow(TypeError)
      await expect(crm.findContactByEmail(undefined as never)).rejects.toThrow(
        'findContactByEmail needs an email string',
      )
      expect(mockFetch).not.toHaveBeenCalled()
    })
  })

  describe('deleteContact', () => {
    it('deletes the contact by id', async () => {
      respondWith(jsonResponse(204))

      await crm.deleteContact('003A0000006Vm9r')

      expect(callLines()).toEqual([`DELETE /sobjects/Contact/${CONTACT_ID}`])
    })

    it('resolves when the contact is already gone', async () => {
      respondWith(sfError(404, 'ENTITY_IS_DELETED', 'entity is deleted'))
      await expect(crm.deleteContact(CONTACT_ID)).resolves.toBeUndefined()
      expect(trackBondFailure).not.toHaveBeenCalled()
    })

    it('throws a TypeError naming an email passed as the id', async () => {
      await expect(crm.deleteContact('ada@example.com')).rejects.toThrow(/looks like an email/)
      await expect(crm.deleteContact(DEAL_ID)).rejects.toThrow(/id of another object/)
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('throws when Salesforce refuses the delete', async () => {
      respondWith(sfError(400, 'DELETE_FAILED', 'contact is linked to a case'))
      await expect(crm.deleteContact(CONTACT_ID)).rejects.toMatchObject({
        status: 400,
        errorCode: 'DELETE_FAILED',
      })
    })
  })

  describe('listContacts', () => {
    it('returns a page and the cursor of the next one', async () => {
      respondWith(
        queryResult([
          contactRecord(CONTACT_ID),
          contactRecord(CONTACT_ID_2),
          contactRecord('003000000000003AAA'),
        ]),
      )

      const page = await crm.listContacts({ limit: 2 })

      expect(soqlAt(0)).toBe(`SELECT ${CONTACT_SELECT} FROM Contact ORDER BY Id ASC LIMIT 3`)
      expect(page.items.map((contact) => contact.id)).toEqual([CONTACT_ID, CONTACT_ID_2])
      expect(page.nextCursor).toBe(CONTACT_ID_2)
    })

    it('continues after the cursor and stops on the last page', async () => {
      respondWith(queryResult([contactRecord(CONTACT_ID_2)]))

      const page = await crm.listContacts({ limit: 2, cursor: CONTACT_ID })

      expect(soqlAt(0)).toBe(
        `SELECT ${CONTACT_SELECT} FROM Contact WHERE Id > '${CONTACT_ID}' ORDER BY Id ASC LIMIT 3`,
      )
      expect(page).toEqual({ items: [expect.objectContaining({ id: CONTACT_ID_2 })] })
      expect(page).not.toHaveProperty('nextCursor')
    })

    it.each([
      [undefined, 101],
      [0, 2],
      [-5, 2],
      [2.9, 3],
      [500, 201],
      [Number.NaN, 101],
    ])('clamps limit %s to a LIMIT of %s', async (limit, soqlLimit) => {
      respondWith(queryResult([]))

      await crm.listContacts(limit === undefined ? undefined : { limit })

      expect(soqlAt(0)).toMatch(new RegExp(`LIMIT ${soqlLimit}$`))
    })

    it.each([
      ['a made-up string', 'page-2'],
      ['an injection attempt', "' OR Id != '"],
      ['an Opportunity id', DEAL_ID],
      ['an empty string', ''],
    ])('throws a TypeError for %s as the cursor', async (_label, cursor) => {
      await expect(crm.listContacts({ cursor })).rejects.toThrow(
        'cursor must be the nextCursor string of the previous listContacts page',
      )
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('throws when a listed record is not a Contact', async () => {
      respondWith(queryResult([{ Id: 'nope' }]))
      await expect(crm.listContacts()).rejects.toThrow(
        'Salesforce listContacts returned a body that is not a Contact record',
      )
    })
  })
})
