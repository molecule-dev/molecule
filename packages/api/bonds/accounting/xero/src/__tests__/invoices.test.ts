/**
 * Tests for Xero invoices: `createInvoice()`, `getInvoice()` and `listInvoices()`.
 *
 * @module
 */

import { describe, expect, it, vi } from 'vitest'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

import type { AccountingInvoiceInput } from '@molecule/api-accounting'
import { trackBondFailure } from '@molecule/api-analytics'

import { XeroApiError } from '../index.js'
import { createInvoice, getInvoice, listInvoices } from '../invoices.js'
import {
  callAt,
  callLines,
  CONTACT_ID,
  INVOICE_ID,
  jsonResponse,
  mockFetch,
  rejectionOf,
  respondWith,
  useXeroTestEnv,
  validationResponse,
  xeroInvoice,
} from './helpers.js'

/** The core shape of the `xeroInvoice()` fixture. */
const MAPPED_INVOICE = {
  id: INVOICE_ID,
  invoiceNumber: 'INV-0042',
  type: 'receivable',
  status: 'authorised',
  contactId: CONTACT_ID,
  contactName: 'Ada Lovelace Ltd',
  currencyCode: 'USD',
  issueDate: '2026-12-17',
  dueDate: '2026-12-31',
  subtotal: 49.95,
  totalTax: 7.49,
  total: 57.44,
  amountDue: 57.44,
  lineItems: [
    {
      description: 'Pro plan — December',
      quantity: 1,
      unitAmount: 49.95,
      accountCode: '200',
      taxType: 'OUTPUT2',
    },
  ],
}

/**
 * Builds a response holding invoices.
 * @param invoices - The invoices.
 * @returns The response.
 */
const invoices = (...entries: Record<string, unknown>[]): Response =>
  jsonResponse(200, { Invoices: entries })

/** A valid `createInvoice()` input. */
const input = (extra: Partial<AccountingInvoiceInput> = {}): AccountingInvoiceInput => ({
  type: 'receivable',
  contactId: CONTACT_ID,
  lineItems: [{ description: 'Pro plan — December', quantity: 1, unitAmount: 49.95 }],
  ...extra,
})

describe('createInvoice', () => {
  useXeroTestEnv()

  it('creates a tax-exclusive draft by default, with four-decimal unit amounts', async () => {
    respondWith(invoices(xeroInvoice({ Status: 'DRAFT' })))

    const invoice = await createInvoice(input(), {})

    expect(callLines()).toEqual(['PUT /Invoices'])
    expect(callAt(0).query).toEqual({ unitdp: '4' })
    expect(callAt(0).body).toEqual({
      Invoices: [
        {
          Type: 'ACCREC',
          Contact: { ContactID: CONTACT_ID },
          LineItems: [{ Description: 'Pro plan — December', Quantity: 1, UnitAmount: 49.95 }],
          LineAmountTypes: 'Exclusive',
          Status: 'DRAFT',
        },
      ],
    })
    expect(invoice).toEqual({ ...MAPPED_INVOICE, status: 'draft' })
  })

  it('sends every optional field, upper-casing the currency', async () => {
    respondWith(invoices(xeroInvoice()))

    await createInvoice(
      input({
        lineItems: [
          {
            description: 'Seats',
            quantity: 3,
            unitAmount: 12.3456,
            accountCode: '200',
            taxType: 'OUTPUT2',
          },
        ],
        dueDate: '2026-12-31',
        currencyCode: 'usd',
        reference: ' order_1234 ',
        status: 'authorised',
      }),
      {},
    )

    expect(callAt(0).body).toEqual({
      Invoices: [
        {
          Type: 'ACCREC',
          Contact: { ContactID: CONTACT_ID },
          LineItems: [
            {
              Description: 'Seats',
              Quantity: 3,
              UnitAmount: 12.3456,
              AccountCode: '200',
              TaxType: 'OUTPUT2',
            },
          ],
          LineAmountTypes: 'Exclusive',
          Status: 'AUTHORISED',
          DueDate: '2026-12-31',
          CurrencyCode: 'USD',
          Reference: 'order_1234',
        },
      ],
    })
  })

  it("creates a bill with the reference as Xero's InvoiceNumber", async () => {
    respondWith(invoices(xeroInvoice({ Type: 'ACCPAY', InvoiceNumber: 'SUP-77' })))

    const bill = await createInvoice(input({ type: 'payable', reference: 'SUP-77' }), {})

    expect(callAt(0).body).toMatchObject({
      Invoices: [{ Type: 'ACCPAY', InvoiceNumber: 'SUP-77' }],
    })
    expect(callAt(0).body).not.toHaveProperty('Invoices.0.Reference')
    expect(bill).toMatchObject({ type: 'payable', invoiceNumber: 'SUP-77' })
  })

  it('leaves out an empty reference', async () => {
    respondWith(invoices(xeroInvoice()))

    await createInvoice(input({ reference: '  ' }), {})

    expect(callAt(0).body).not.toHaveProperty('Invoices.0.Reference')
  })

  it("throws Xero's validation errors", async () => {
    respondWith(validationResponse('Account code must be specified'))

    const error = await rejectionOf(() => createInvoice(input({ status: 'authorised' }), {}))

    expect(error).toBeInstanceOf(XeroApiError)
    expect(error).toMatchObject({
      status: 400,
      operation: 'createInvoice',
      validationErrors: ['Account code must be specified'],
    })
  })

  it('throws XeroApiError when the response holds no invoice', async () => {
    respondWith(invoices())

    await expect(createInvoice(input(), {})).rejects.toThrow(
      /createInvoice returned a body that is not an Invoices array with the invoice/,
    )
  })

  describe('input validation', () => {
    it.each([
      ['an unknown type', { type: 'sales' }, /type must be 'receivable' .* or 'payable'/],
      [
        'an invoice number as the contact id',
        { contactId: 'INV-0042' },
        /contactId must be a Xero ContactID/,
      ],
      ['no line items', { lineItems: [] }, /at least one line item/],
      ['line items that are not an array', { lineItems: 'Pro plan' }, /at least one line item/],
      [
        'a line without a description',
        { lineItems: [{ description: ' ', quantity: 1, unitAmount: 1 }] },
        /lineItems\[0\]\.description/,
      ],
      ['a line that is not an object', { lineItems: ['Pro plan'] }, /lineItems\[0\] must be/],
      [
        'a NaN quantity',
        { lineItems: [{ description: 'a', quantity: Number.NaN, unitAmount: 1 }] },
        /quantity must be a finite number/,
      ],
      [
        'a string unit amount',
        { lineItems: [{ description: 'a', quantity: 1, unitAmount: '49.95' }] },
        /unitAmount must be a finite number in currency units/,
      ],
      [
        'an empty account code',
        { lineItems: [{ description: 'a', quantity: 1, unitAmount: 1, accountCode: '' }] },
        /accountCode must be a non-empty string/,
      ],
      [
        'the American spelling of authorised',
        { status: 'authorized' },
        /status must be 'draft' or 'authorised', got "authorized" — spelled 'authorised'/,
      ],
      ['a paid status', { status: 'paid' }, /status must be 'draft' or 'authorised'/],
      [
        'an impossible due date',
        { dueDate: '2026-02-30' },
        /dueDate must be a calendar date written YYYY-MM-DD/,
      ],
      ['a US-format due date', { dueDate: '12/31/2026' }, /dueDate must be/],
      ['a timestamp due date', { dueDate: '2026-12-31T00:00:00.000Z' }, /dueDate must be/],
      ['a Date object due date', { dueDate: new Date('2026-12-31') }, /dueDate must be/],
      ['a currency name', { currencyCode: 'dollars' }, /currencyCode must be an ISO 4217 code/],
      ['a numeric reference', { reference: 1234 }, /reference must be a string/],
    ])('throws a TypeError for %s without calling Xero', async (_label, extra, message) => {
      const error = await rejectionOf(() =>
        createInvoice({ ...input(), ...extra } as unknown as AccountingInvoiceInput, {}),
      )

      expect(error).toBeInstanceOf(TypeError)
      expect((error as Error).message).toMatch(message)
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('throws a TypeError for input that is not an object', async () => {
      const error = await rejectionOf(() =>
        createInvoice(undefined as unknown as AccountingInvoiceInput, {}),
      )

      expect(error).toBeInstanceOf(TypeError)
      expect(mockFetch).not.toHaveBeenCalled()
    })
  })
})

describe('getInvoice', () => {
  useXeroTestEnv()

  it('reads an invoice by its InvoiceID, with line items and four-decimal amounts', async () => {
    respondWith(invoices(xeroInvoice()))

    await expect(getInvoice(INVOICE_ID, {})).resolves.toEqual(MAPPED_INVOICE)
    expect(callLines()).toEqual([`GET /Invoices/${INVOICE_ID}`])
    expect(callAt(0).query).toEqual({ unitdp: '4' })
  })

  it('resolves null on 404 without reporting a failure', async () => {
    respondWith(new Response('', { status: 404 }))

    await expect(getInvoice(INVOICE_ID, {})).resolves.toBeNull()
    expect(trackBondFailure).not.toHaveBeenCalled()
  })

  it('resolves null for an empty Invoices array', async () => {
    respondWith(invoices())

    await expect(getInvoice(INVOICE_ID, {})).resolves.toBeNull()
  })

  it.each(['INV-0042', '', 'order_1234'])(
    'resolves null for %j, which is not an InvoiceID, without calling Xero',
    async (id) => {
      await expect(getInvoice(id, {})).resolves.toBeNull()
      expect(mockFetch).not.toHaveBeenCalled()
    },
  )

  it('reads the legacy /Date()/ fields, in their offset, when the date strings are absent', async () => {
    respondWith(
      invoices(
        xeroInvoice({
          DateString: undefined,
          Date: '/Date(1797465600000+0000)/',
          DueDateString: undefined,
          DueDate: '/Date(1798632000000+1300)/',
        }),
      ),
    )

    const invoice = await getInvoice(INVOICE_ID, {})

    expect(invoice?.issueDate).toBe('2026-12-17')
    expect(invoice?.dueDate).toBe('2026-12-31')
  })

  it("reads Xero's DELETED status as voided", async () => {
    respondWith(invoices(xeroInvoice({ Status: 'DELETED' })))

    await expect(getInvoice(INVOICE_ID, {})).resolves.toMatchObject({ status: 'voided' })
  })

  it('reads a description-only line as quantity 0 and unit amount 0', async () => {
    respondWith(invoices(xeroInvoice({ LineItems: [{ Description: 'Thank you!' }] })))

    const invoice = await getInvoice(INVOICE_ID, {})

    expect(invoice?.lineItems).toEqual([{ description: 'Thank you!', quantity: 0, unitAmount: 0 }])
  })

  it('leaves out fields Xero did not send', async () => {
    respondWith(
      invoices({
        Type: 'ACCPAY',
        InvoiceID: INVOICE_ID,
        Status: 'SUBMITTED',
        Contact: { ContactID: CONTACT_ID },
      }),
    )

    await expect(getInvoice(INVOICE_ID, {})).resolves.toEqual({
      id: INVOICE_ID,
      type: 'payable',
      status: 'submitted',
      contactId: CONTACT_ID,
      lineItems: [],
    })
  })

  it.each([
    ['an unknown status', { Status: 'ARCHIVED' }],
    ['a credit note type', { Type: 'ACCRECCREDIT' }],
    ['no contact', { Contact: undefined }],
    ['line items that are not a list', { LineItems: 'none' }],
    ['a line that is not an object', { LineItems: [null] }],
  ])('throws XeroApiError for an invoice with %s', async (_label, extra) => {
    respondWith(invoices(xeroInvoice(extra)))

    const error = await rejectionOf(() => getInvoice(INVOICE_ID, {}))

    expect(error).toBeInstanceOf(XeroApiError)
    expect((error as Error).message).toMatch(
      /getInvoice returned a body that is not a list of readable invoices/,
    )
  })

  it('throws XeroApiError for a body without an Invoices array', async () => {
    respondWith(jsonResponse(200, { Contacts: [] }))

    await expect(getInvoice(INVOICE_ID, {})).rejects.toBeInstanceOf(XeroApiError)
  })
})

describe('listInvoices', () => {
  useXeroTestEnv()

  it('reads page 1 with line items when called without options', async () => {
    respondWith(
      invoices(xeroInvoice(), xeroInvoice({ InvoiceID: 'e0e0e0e0-1111-4222-8333-444455556666' })),
    )

    const list = await listInvoices(undefined, {})

    expect(callLines()).toEqual(['GET /Invoices'])
    expect(callAt(0).query).toEqual({ unitdp: '4', page: '1' })
    expect(list).toHaveLength(2)
    expect(list[0]).toEqual(MAPPED_INVOICE)
  })

  it('filters by status and contact and reads the requested page', async () => {
    respondWith(invoices())

    await expect(
      listInvoices({ status: 'authorised', contactId: CONTACT_ID, page: 3 }, {}),
    ).resolves.toEqual([])
    expect(callAt(0).query).toEqual({
      unitdp: '4',
      page: '3',
      Statuses: 'AUTHORISED',
      ContactIDs: CONTACT_ID,
    })
  })

  it.each([
    ['draft', 'DRAFT'],
    ['submitted', 'SUBMITTED'],
    ['paid', 'PAID'],
    ['voided', 'VOIDED,DELETED'],
    [' PAID ', 'PAID'],
  ])('maps status %j to Statuses=%s', async (status, statuses) => {
    respondWith(invoices())

    await listInvoices({ status }, {})

    expect(callAt(0).query.Statuses).toBe(statuses)
  })

  it.each([
    [
      'the American spelling of authorised',
      { status: 'authorized' },
      /status must be 'draft', 'submitted', 'authorised', 'paid' or 'voided', got "authorized" — spelled 'authorised'/,
    ],
    ['an unknown status', { status: 'open' }, /status must be 'draft', .* got "open"$/],
    ['a non-string status', { status: 1 }, /status must be/],
    [
      'a contact name as the contact id',
      { contactId: 'Ada Lovelace Ltd' },
      /contactId must be a Xero ContactID/,
    ],
    ['page 0', { page: 0 }, /page must be an integer from 1, got 0/],
    ['a fractional page', { page: 1.5 }, /page must be an integer/],
    ['a string page', { page: '2' }, /page must be an integer/],
  ])('throws a TypeError for %s without calling Xero', async (_label, options, message) => {
    const error = await rejectionOf(() =>
      listInvoices(options as unknown as Parameters<typeof listInvoices>[0], {}),
    )

    expect(error).toBeInstanceOf(TypeError)
    expect((error as Error).message).toMatch(message)
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('throws a TypeError for options that are not an object', async () => {
    const error = await rejectionOf(() =>
      listInvoices('authorised' as unknown as Parameters<typeof listInvoices>[0], {}),
    )

    expect(error).toBeInstanceOf(TypeError)
    expect(mockFetch).not.toHaveBeenCalled()
  })
})
