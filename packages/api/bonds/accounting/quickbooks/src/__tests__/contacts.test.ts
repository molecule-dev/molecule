/**
 * Tests for QuickBooks contacts: `upsertContact()` (customers and vendors,
 * matching, races, stale sync tokens) and `getContact()`.
 *
 * @module
 */

import { describe, expect, it, vi } from 'vitest'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

import { trackBondFailure } from '@molecule/api-analytics'

import { getContact, upsertContact } from '../contacts.js'
import { QuickBooksApiError } from '../index.js'
import {
  callAt,
  callLines,
  entityResponse,
  faultResponse,
  jsonResponse,
  mockFetch,
  notFoundResponse,
  qbCustomer,
  qbVendor,
  queryResponse,
  rejectionOf,
  respondWith,
  useQuickBooksTestEnv,
} from './helpers.js'

const NAME = 'Ada Lovelace Ltd'

describe('upsertContact', () => {
  useQuickBooksTestEnv()

  describe('without an id', () => {
    it('creates a customer when no active customer has the name', async () => {
      respondWith(
        queryResponse('Customer', []),
        entityResponse(
          'Customer',
          qbCustomer('58', NAME, { PrimaryEmailAddr: { Address: 'billing@ada.example' } }),
        ),
      )

      const contact = await upsertContact(
        { name: `  ${NAME} `, email: ' billing@ada.example ', taxNumber: ' 12-3456789 ' },
        {},
      )

      expect(callLines()).toEqual([
        `GET /query select * from Customer where DisplayName = '${NAME}'`,
        'POST /customer',
      ])
      expect(callAt(1).body).toEqual({
        DisplayName: NAME,
        PrimaryEmailAddr: { Address: 'billing@ada.example' },
        PrimaryTaxIdentifier: '12-3456789',
      })
      expect(contact).toEqual({
        id: 'customer:58',
        name: NAME,
        email: 'billing@ada.example',
        isCustomer: true,
        isSupplier: false,
      })
    })

    it('escapes the name in the query, so it cannot add a clause', async () => {
      const name = "Bob's Shop' OR DisplayName LIKE '%"
      respondWith(queryResponse('Customer', []), entityResponse('Customer', qbCustomer('59', name)))

      await upsertContact({ name }, {})

      expect(callAt(0).statement).toBe(
        "select * from Customer where DisplayName = 'Bob\\'s Shop\\' OR DisplayName LIKE \\'%'",
      )
    })

    it('sparse-updates the customer with the same name, carrying its SyncToken', async () => {
      respondWith(
        queryResponse('Customer', [qbCustomer('58', NAME, { SyncToken: '3' })]),
        entityResponse('Customer', qbCustomer('58', NAME, { SyncToken: '4' })),
      )

      const contact = await upsertContact({ name: NAME, email: 'new@ada.example' }, {})

      expect(callLines()).toEqual([
        `GET /query select * from Customer where DisplayName = '${NAME}'`,
        'POST /customer',
      ])
      expect(callAt(1).body).toEqual({
        DisplayName: NAME,
        PrimaryEmailAddr: { Address: 'new@ada.example' },
        Id: '58',
        SyncToken: '3',
        sparse: true,
      })
      expect(contact.id).toBe('customer:58')
    })

    it('matches the name ignoring case, preferring an exact-case match', async () => {
      respondWith(
        queryResponse('Customer', [qbCustomer('60', NAME.toUpperCase()), qbCustomer('61', NAME)]),
        entityResponse('Customer', qbCustomer('61', NAME)),
      )

      await upsertContact({ name: NAME }, {})

      expect(callAt(1).body).toMatchObject({ Id: '61' })
    })

    it('never updates a row QuickBooks returned whose name differs', async () => {
      respondWith(
        queryResponse('Customer', [qbCustomer('70', 'Someone Else Ltd')]),
        entityResponse('Customer', qbCustomer('71', NAME)),
      )

      await upsertContact({ name: NAME }, {})

      expect(callAt(1).body).not.toHaveProperty('Id')
    })

    it('writes a vendor, with its own tax id field, when isSupplier is true', async () => {
      respondWith(
        queryResponse('Vendor', []),
        entityResponse('Vendor', qbVendor('12', 'Cloud Hosting Co')),
      )

      const contact = await upsertContact(
        { name: 'Cloud Hosting Co', taxNumber: '98-7654321', isSupplier: true },
        {},
      )

      expect(callLines()).toEqual([
        "GET /query select * from Vendor where DisplayName = 'Cloud Hosting Co'",
        'POST /vendor',
      ])
      expect(callAt(1).body).toEqual({
        DisplayName: 'Cloud Hosting Co',
        TaxIdentifier: '98-7654321',
      })
      expect(contact).toEqual({
        id: 'vendor:12',
        name: 'Cloud Hosting Co',
        isCustomer: false,
        isSupplier: true,
      })
    })

    it('reads isCustomer: false as a vendor and isSupplier: false as a customer', async () => {
      respondWith(
        queryResponse('Vendor', []),
        entityResponse('Vendor', qbVendor('12', 'A')),
        queryResponse('Customer', []),
        entityResponse('Customer', qbCustomer('13', 'B')),
      )

      await upsertContact({ name: 'A', isCustomer: false }, {})
      await upsertContact({ name: 'B', isSupplier: false }, {})

      expect(callLines()[1]).toBe('POST /vendor')
      expect(callLines()[3]).toBe('POST /customer')
    })

    it('recovers a lost create race by updating the contact the other call created, without telemetry', async () => {
      respondWith(
        queryResponse('Customer', []),
        faultResponse(
          400,
          '6240',
          'Duplicate Name Exists Error',
          'The name supplied already exists. : Another customer, vendor or employee is already using this name. Please use a different name.',
        ),
        queryResponse('Customer', [qbCustomer('58', NAME, { SyncToken: '0' })]),
        entityResponse('Customer', qbCustomer('58', NAME, { SyncToken: '1' })),
      )

      const contact = await upsertContact({ name: NAME }, {})

      expect(callLines()).toEqual([
        `GET /query select * from Customer where DisplayName = '${NAME}'`,
        'POST /customer',
        `GET /query select * from Customer where DisplayName = '${NAME}'`,
        'POST /customer',
      ])
      expect(callAt(3).body).toMatchObject({ Id: '58', SyncToken: '0', sparse: true })
      expect(contact.id).toBe('customer:58')
      expect(trackBondFailure).not.toHaveBeenCalled()
    })

    it('explains a name taken outside the list (a vendor or an employee)', async () => {
      respondWith(
        queryResponse('Customer', []),
        faultResponse(
          400,
          '6240',
          'Duplicate Name Exists Error',
          'The name supplied already exists.',
        ),
        queryResponse('Customer', []),
      )

      const error = await rejectionOf(() => upsertContact({ name: NAME }, {}))

      expect(error).toBeInstanceOf(QuickBooksApiError)
      expect(error).toMatchObject({ status: 400, code: '6240' })
      expect((error as Error).message).toMatch(
        /unique across customers, vendors and employees.*taken outside the customer list/,
      )
      expect(trackBondFailure).toHaveBeenCalledWith(
        expect.objectContaining({
          operation: 'upsertContact',
          error: { name: 'QuickBooksHttp400' },
        }),
      )
    })

    it('throws any other create rejection without searching again', async () => {
      respondWith(
        queryResponse('Customer', []),
        faultResponse(
          400,
          '6000',
          'A business validation error has occurred',
          'Invalid email address',
        ),
      )

      const error = await rejectionOf(() => upsertContact({ name: NAME, email: 'nope' }, {}))

      expect(error).toMatchObject({ code: '6000' })
      expect(mockFetch).toHaveBeenCalledTimes(2)
    })
  })

  describe('with an id', () => {
    it('reads the record for its SyncToken, then sparse-updates it', async () => {
      respondWith(
        entityResponse('Customer', qbCustomer('58', 'Old Name', { SyncToken: '7' })),
        entityResponse('Customer', qbCustomer('58', NAME, { SyncToken: '8' })),
      )

      const contact = await upsertContact({ id: 'customer:58', name: NAME }, {})

      expect(callLines()).toEqual(['GET /customer/58', 'POST /customer'])
      expect(callAt(1).body).toEqual({ DisplayName: NAME, Id: '58', SyncToken: '7', sparse: true })
      expect(contact).toMatchObject({ id: 'customer:58', name: NAME })
    })

    it('updates a vendor by a vendor id', async () => {
      respondWith(
        entityResponse('Vendor', qbVendor('12', 'Cloud Hosting Co')),
        entityResponse('Vendor', qbVendor('12', 'Cloud Hosting Co')),
      )

      await upsertContact({ id: 'vendor:12', name: 'Cloud Hosting Co', isSupplier: true }, {})

      expect(callLines()).toEqual(['GET /vendor/12', 'POST /vendor'])
    })

    it('re-reads once and retries when another write made the SyncToken stale', async () => {
      respondWith(
        entityResponse('Customer', qbCustomer('58', NAME, { SyncToken: '1' })),
        faultResponse(
          400,
          '5010',
          'Stale Object Error',
          'Stale Object Error : You and someone else were working on the same thing.',
        ),
        entityResponse('Customer', qbCustomer('58', NAME, { SyncToken: '2' })),
        entityResponse('Customer', qbCustomer('58', NAME, { SyncToken: '3' })),
      )

      const contact = await upsertContact({ id: 'customer:58', name: NAME }, {})

      expect(callLines()).toEqual([
        'GET /customer/58',
        'POST /customer',
        'GET /customer/58',
        'POST /customer',
      ])
      expect(callAt(1).body).toMatchObject({ SyncToken: '1' })
      expect(callAt(3).body).toMatchObject({ SyncToken: '2' })
      expect(contact.id).toBe('customer:58')
    })

    it('throws when the retry is stale again', async () => {
      const stale = (): Response => faultResponse(400, '5010', 'Stale Object Error')
      respondWith(
        entityResponse('Customer', qbCustomer('58', NAME)),
        stale(),
        entityResponse('Customer', qbCustomer('58', NAME)),
        stale(),
      )

      const error = await rejectionOf(() => upsertContact({ id: 'customer:58', name: NAME }, {}))

      expect(error).toMatchObject({ code: '5010' })
      expect(mockFetch).toHaveBeenCalledTimes(4)
    })

    it('throws any other update rejection', async () => {
      respondWith(
        entityResponse('Customer', qbCustomer('58', NAME)),
        faultResponse(400, '6000', 'A business validation error has occurred'),
      )

      const error = await rejectionOf(() => upsertContact({ id: 'customer:58', name: NAME }, {}))

      expect(error).toMatchObject({ status: 400, code: '6000' })
      expect(mockFetch).toHaveBeenCalledTimes(2)
    })

    it('throws, naming the id, when no record has it', async () => {
      respondWith(notFoundResponse())

      const error = await rejectionOf(() => upsertContact({ id: 'customer:999', name: NAME }, {}))

      expect(error).toBeInstanceOf(QuickBooksApiError)
      expect((error as Error).message).toMatch(/no QuickBooks customer has id customer:999/)
      expect(mockFetch).toHaveBeenCalledTimes(1)
    })
  })

  describe('validation', () => {
    it.each([
      ['a missing contact', undefined, /needs a contact object/],
      ['an empty name', { name: '  ' }, /non-empty name/],
      ['a non-string name', { name: 42 }, /non-empty name/],
      ['a name over 500 characters', { name: 'a'.repeat(501) }, /at most 500 characters/],
      ['a newline in the name', { name: 'Ada\nLovelace' }, /control characters/],
      ['a bare QuickBooks id', { id: '58', name: NAME }, /such as 'customer:58'/],
      ['an invoice id', { id: 'invoice:1', name: NAME }, /such as 'customer:58'/],
      ['a non-boolean flag', { name: NAME, isSupplier: 'yes' }, /isSupplier must be a boolean/],
      [
        'both flags',
        { name: NAME, isCustomer: true, isSupplier: true },
        /both a customer and a supplier/,
      ],
      [
        'flags that contradict the id',
        { id: 'customer:58', name: NAME, isSupplier: true },
        /is a QuickBooks customer, but isCustomer \/ isSupplier say vendor/,
      ],
      ['a non-string email', { name: NAME, email: 5 }, /email must be a string/],
      ['a non-string taxNumber', { name: NAME, taxNumber: 5 }, /taxNumber must be a string/],
    ])('refuses %s without calling QuickBooks', async (_label, input, message) => {
      const error = await rejectionOf(() => upsertContact(input as never, {}))

      expect(error).toBeInstanceOf(TypeError)
      expect((error as Error).message).toMatch(message)
      expect(mockFetch).not.toHaveBeenCalled()
    })
  })

  it('never reads a tax id back (QuickBooks masks it)', async () => {
    respondWith(
      queryResponse('Customer', []),
      entityResponse('Customer', qbCustomer('58', NAME, { PrimaryTaxIdentifier: 'XXXXXX6789' })),
    )

    const contact = await upsertContact({ name: NAME, taxNumber: '12-3456789' }, {})

    expect(contact).not.toHaveProperty('taxNumber')
  })

  it('rejects a saved record without a display name as an unreadable answer', async () => {
    respondWith(queryResponse('Customer', []), entityResponse('Customer', { Id: '58' }))

    const error = await rejectionOf(() => upsertContact({ name: NAME }, {}))

    expect((error as Error).message).toMatch(/not a Customer with an Id and a DisplayName/)
    expect(trackBondFailure).toHaveBeenCalledWith(
      expect.objectContaining({ error: { name: 'QuickBooksInvalidResponse' } }),
    )
  })
})

describe('getContact', () => {
  useQuickBooksTestEnv()

  it('reads a customer by its customer id', async () => {
    respondWith(
      entityResponse(
        'Customer',
        qbCustomer('58', NAME, { PrimaryEmailAddr: { Address: 'billing@ada.example' } }),
      ),
    )

    await expect(getContact('customer:58', {})).resolves.toEqual({
      id: 'customer:58',
      name: NAME,
      email: 'billing@ada.example',
      isCustomer: true,
      isSupplier: false,
    })
    expect(callLines()).toEqual(['GET /customer/58'])
  })

  it('reads a vendor by its vendor id', async () => {
    respondWith(entityResponse('Vendor', qbVendor('12', 'Cloud Hosting Co')))

    await expect(getContact('vendor:12', {})).resolves.toMatchObject({
      id: 'vendor:12',
      isSupplier: true,
      isCustomer: false,
    })
    expect(callLines()).toEqual(['GET /vendor/12'])
  })

  it.each([
    '58',
    'customer:abc',
    'invoice:129',
    'customer:58/../../vendor/1',
    '',
    'billing@ada.example',
  ])('resolves null for %j without calling QuickBooks', async (id) => {
    await expect(getContact(id, {})).resolves.toBeNull()
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('resolves null for a missing or deleted record (fault 610 or 404), without telemetry', async () => {
    respondWith(notFoundResponse(), jsonResponse(404))

    await expect(getContact('customer:999', {})).resolves.toBeNull()
    await expect(getContact('vendor:999', {})).resolves.toBeNull()
    expect(trackBondFailure).not.toHaveBeenCalled()
  })

  it('throws any other 400', async () => {
    respondWith(faultResponse(400, '2500', 'Invalid Reference Id'))

    const error = await rejectionOf(() => getContact('customer:58', {}))

    expect(error).toMatchObject({ status: 400, code: '2500', operation: 'getContact' })
  })
})
