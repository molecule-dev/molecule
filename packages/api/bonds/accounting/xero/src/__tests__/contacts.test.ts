/**
 * Tests for Xero contacts: `upsertContact()` and `getContact()`.
 *
 * @module
 */

import { describe, expect, it, vi } from 'vitest'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

import { trackBondFailure } from '@molecule/api-analytics'

import { getContact, upsertContact, XERO_CONTACT_SEARCH_MAX_PAGES } from '../contacts.js'
import { XeroApiError } from '../index.js'
import {
  callAt,
  callLines,
  CONTACT_ID,
  jsonResponse,
  mockFetch,
  OTHER_CONTACT_ID,
  rejectionOf,
  respondWith,
  useXeroTestEnv,
  validationResponse,
  xeroContact,
} from './helpers.js'

const NAME_TAKEN =
  'The contact name Ada Lovelace Ltd is already assigned to another contact. The contact name must be unique across all active contacts.'

/**
 * Builds a page of Xero contacts.
 * @param contacts - The contacts on the page.
 * @returns The response.
 */
const page = (...contacts: Record<string, unknown>[]): Response =>
  jsonResponse(200, { Contacts: contacts })

/**
 * Builds a full page (100) of contacts that only partially match a name search.
 * @param prefix - A distinguishing prefix for the generated ids.
 * @returns The response.
 */
const fullPageOfNearMatches = (prefix: number): Response =>
  page(
    ...Array.from({ length: 100 }, (_, index) =>
      xeroContact(
        `${String(prefix).padStart(8, '0')}-0000-4000-8000-${String(index).padStart(12, '0')}`,
        `Ada Lovelace Ltd branch ${index}`,
      ),
    ),
  )

describe('getContact', () => {
  useXeroTestEnv()

  it('reads a contact by its ContactID and maps it', async () => {
    respondWith(
      page(
        xeroContact(CONTACT_ID, 'Ada Lovelace Ltd', {
          EmailAddress: 'billing@ada.example',
          TaxNumber: 'GB123456789',
          IsCustomer: true,
        }),
      ),
    )

    await expect(getContact(CONTACT_ID, {})).resolves.toEqual({
      id: CONTACT_ID,
      name: 'Ada Lovelace Ltd',
      email: 'billing@ada.example',
      taxNumber: 'GB123456789',
      isCustomer: true,
      isSupplier: false,
    })
    expect(callLines()).toEqual([`GET /Contacts/${CONTACT_ID}`])
  })

  it('leaves out the empty strings Xero sends for unset fields', async () => {
    respondWith(page(xeroContact(CONTACT_ID, 'Ada Lovelace Ltd')))

    const contact = await getContact(CONTACT_ID, {})

    expect(contact).not.toHaveProperty('email')
    expect(contact).not.toHaveProperty('taxNumber')
  })

  it('resolves null on 404 without reporting a failure', async () => {
    respondWith(new Response('The resource you are looking for cannot be found', { status: 404 }))

    await expect(getContact(CONTACT_ID, {})).resolves.toBeNull()
    expect(trackBondFailure).not.toHaveBeenCalled()
  })

  it('resolves null for an empty Contacts array', async () => {
    respondWith(page())

    await expect(getContact(CONTACT_ID, {})).resolves.toBeNull()
  })

  it.each(['billing@ada.example', 'Ada Lovelace Ltd', 'CUST-001', '', '../Invoices'])(
    'resolves null for %j, which is not a ContactID, without calling Xero',
    async (id) => {
      await expect(getContact(id, {})).resolves.toBeNull()
      expect(mockFetch).not.toHaveBeenCalled()
    },
  )

  it('throws XeroApiError for a body without a Contacts array', async () => {
    respondWith(jsonResponse(200, { Invoices: [] }))

    const error = await rejectionOf(() => getContact(CONTACT_ID, {}))

    expect(error).toBeInstanceOf(XeroApiError)
    expect((error as Error).message).toMatch(/getContact returned a body that is not/)
    expect(trackBondFailure).toHaveBeenCalledWith(
      expect.objectContaining({ error: { name: 'XeroInvalidResponse' } }),
    )
  })

  it('throws XeroApiError for a contact without an id', async () => {
    respondWith(page({ Name: 'No id' }))

    await expect(getContact(CONTACT_ID, {})).rejects.toBeInstanceOf(XeroApiError)
  })
})

describe('upsertContact', () => {
  useXeroTestEnv()

  describe('with an id', () => {
    it('updates that contact with only the fields present', async () => {
      respondWith(
        page(xeroContact(CONTACT_ID, 'Ada Lovelace Ltd', { EmailAddress: 'billing@ada.example' })),
      )

      const contact = await upsertContact(
        { id: CONTACT_ID, name: '  Ada Lovelace Ltd ', email: ' billing@ada.example ' },
        {},
      )

      expect(callLines()).toEqual([`POST /Contacts/${CONTACT_ID}`])
      expect(callAt(0).body).toEqual({
        Contacts: [
          { ContactID: CONTACT_ID, Name: 'Ada Lovelace Ltd', EmailAddress: 'billing@ada.example' },
        ],
      })
      expect(contact).toMatchObject({ id: CONTACT_ID, email: 'billing@ada.example' })
    })

    it('never sends isCustomer / isSupplier, which Xero sets itself', async () => {
      respondWith(page(xeroContact(CONTACT_ID, 'Ada')))

      await upsertContact(
        { id: CONTACT_ID, name: 'Ada', taxNumber: 'GB1', isCustomer: true, isSupplier: true },
        {},
      )

      expect(callAt(0).body).toEqual({
        Contacts: [{ ContactID: CONTACT_ID, Name: 'Ada', TaxNumber: 'GB1' }],
      })
    })

    it('sends an empty email to clear it', async () => {
      respondWith(page(xeroContact(CONTACT_ID, 'Ada')))

      await upsertContact({ id: CONTACT_ID, name: 'Ada', email: '' }, {})

      expect(callAt(0).body).toEqual({
        Contacts: [{ ContactID: CONTACT_ID, Name: 'Ada', EmailAddress: '' }],
      })
    })
  })

  describe('without an id', () => {
    it('updates the active contact with the same name, compared case-insensitively', async () => {
      respondWith(
        page(
          xeroContact(OTHER_CONTACT_ID, 'Ada Lovelace Ltd (old)'),
          xeroContact(CONTACT_ID, 'ADA LOVELACE LTD'),
        ),
        page(xeroContact(CONTACT_ID, 'Ada Lovelace Ltd', { EmailAddress: 'billing@ada.example' })),
      )

      const contact = await upsertContact(
        { name: 'Ada Lovelace Ltd', email: 'billing@ada.example' },
        {},
      )

      expect(callLines()).toEqual(['GET /Contacts', `POST /Contacts/${CONTACT_ID}`])
      expect(callAt(0).query).toEqual({
        searchTerm: 'Ada Lovelace Ltd',
        page: '1',
        summaryOnly: 'true',
      })
      expect(callAt(1).body).toEqual({
        Contacts: [
          { ContactID: CONTACT_ID, Name: 'Ada Lovelace Ltd', EmailAddress: 'billing@ada.example' },
        ],
      })
      expect(contact.id).toBe(CONTACT_ID)
    })

    it('prefers the exact-case match when several differ only in case', async () => {
      respondWith(
        page(
          xeroContact(OTHER_CONTACT_ID, 'ada lovelace ltd'),
          xeroContact(CONTACT_ID, 'Ada Lovelace Ltd'),
        ),
        page(xeroContact(CONTACT_ID, 'Ada Lovelace Ltd')),
      )

      await upsertContact({ name: 'Ada Lovelace Ltd' }, {})

      expect(callLines()[1]).toBe(`POST /Contacts/${CONTACT_ID}`)
    })

    it('creates the contact when no active contact has the name', async () => {
      respondWith(
        page(xeroContact(OTHER_CONTACT_ID, 'Ada Lovelace Ltd branch')),
        page(xeroContact(CONTACT_ID, 'Ada Lovelace Ltd')),
      )

      const contact = await upsertContact({ name: 'Ada Lovelace Ltd' }, {})

      expect(callLines()).toEqual(['GET /Contacts', 'PUT /Contacts'])
      expect(callAt(1).body).toEqual({ Contacts: [{ Name: 'Ada Lovelace Ltd' }] })
      expect(contact).toEqual({
        id: CONTACT_ID,
        name: 'Ada Lovelace Ltd',
        isCustomer: false,
        isSupplier: false,
      })
    })

    it('reads further pages of a full search page before deciding the name is new', async () => {
      respondWith(
        fullPageOfNearMatches(1),
        page(xeroContact(CONTACT_ID, 'Ada Lovelace Ltd')),
        page(xeroContact(CONTACT_ID, 'Ada Lovelace Ltd')),
      )

      await upsertContact({ name: 'Ada Lovelace Ltd' }, {})

      expect(callLines()).toEqual([
        'GET /Contacts',
        'GET /Contacts',
        `POST /Contacts/${CONTACT_ID}`,
      ])
      expect(callAt(1).query.page).toBe('2')
    })

    it(`stops searching after ${XERO_CONTACT_SEARCH_MAX_PAGES} full pages`, async () => {
      for (let index = 0; index < XERO_CONTACT_SEARCH_MAX_PAGES; index++) {
        respondWith(fullPageOfNearMatches(index + 1))
      }
      respondWith(page(xeroContact(CONTACT_ID, 'Ada Lovelace Ltd')))

      await upsertContact({ name: 'Ada Lovelace Ltd' }, {})

      expect(callLines()).toEqual([
        ...Array.from({ length: XERO_CONTACT_SEARCH_MAX_PAGES }, () => 'GET /Contacts'),
        'PUT /Contacts',
      ])
    })

    it('updates the contact a concurrent call created when the create loses the race', async () => {
      respondWith(
        page(),
        validationResponse(NAME_TAKEN),
        page(xeroContact(CONTACT_ID, 'Ada Lovelace Ltd')),
        page(xeroContact(CONTACT_ID, 'Ada Lovelace Ltd')),
      )

      const contact = await upsertContact({ name: 'Ada Lovelace Ltd' }, {})

      expect(callLines()).toEqual([
        'GET /Contacts',
        'PUT /Contacts',
        'GET /Contacts',
        `POST /Contacts/${CONTACT_ID}`,
      ])
      expect(contact.id).toBe(CONTACT_ID)
      expect(trackBondFailure).not.toHaveBeenCalled()
    })

    it('throws the name conflict when the contact holding the name cannot be found', async () => {
      respondWith(page(), validationResponse(NAME_TAKEN), page())

      const error = await rejectionOf(() => upsertContact({ name: 'Ada Lovelace Ltd' }, {}))

      expect(error).toBeInstanceOf(XeroApiError)
      expect(error).toMatchObject({ status: 400, validationErrors: [NAME_TAKEN] })
      expect(trackBondFailure).toHaveBeenCalledTimes(1)
    })

    it('throws any other validation error from the create without searching again', async () => {
      respondWith(page(), validationResponse('Email address must be valid.'))

      const error = await rejectionOf(() =>
        upsertContact({ name: 'Ada Lovelace Ltd', email: 'not-an-email' }, {}),
      )

      expect(error).toMatchObject({
        status: 400,
        operation: 'upsertContact',
        validationErrors: ['Email address must be valid.'],
      })
      expect(callLines()).toEqual(['GET /Contacts', 'PUT /Contacts'])
      expect(trackBondFailure).toHaveBeenCalledWith(
        expect.objectContaining({ operation: 'upsertContact', error: { name: 'XeroHttp400' } }),
      )
    })
  })

  describe('input validation', () => {
    it.each([
      ['an empty name', { name: '' }, /non-empty name/],
      ['a blank name', { name: '   ' }, /non-empty name/],
      ['a missing name', { email: 'a@b.example' }, /non-empty name/],
      ['a name over 255 characters', { name: 'x'.repeat(256) }, /at most 255/],
      [
        'an email as the id',
        { id: 'billing@ada.example', name: 'Ada' },
        /Xero ContactID .*"billing@ada\.example"/,
      ],
      ['a non-string email', { name: 'Ada', email: 42 }, /email must be a string/],
      ['a non-string taxNumber', { name: 'Ada', taxNumber: 123 }, /taxNumber must be a string/],
    ])('throws a TypeError for %s without calling Xero', async (_label, input, message) => {
      const error = await rejectionOf(() =>
        upsertContact(input as unknown as Parameters<typeof upsertContact>[0], {}),
      )

      expect(error).toBeInstanceOf(TypeError)
      expect((error as Error).message).toMatch(message)
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('throws a TypeError for input that is not an object', async () => {
      const error = await rejectionOf(() =>
        upsertContact(null as unknown as Parameters<typeof upsertContact>[0], {}),
      )

      expect(error).toBeInstanceOf(TypeError)
    })
  })
})
