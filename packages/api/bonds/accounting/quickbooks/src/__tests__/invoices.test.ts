/**
 * Tests for QuickBooks invoices and bills: `createInvoice()`, `getInvoice()`,
 * `listInvoices()`, status and line mapping, and sales-item resolution.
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

import { QuickBooksApiError } from '../index.js'
import { createInvoice, getInvoice, listInvoices } from '../invoices.js'
import {
  callAt,
  callLines,
  countResponse,
  entityResponse,
  faultResponse,
  jsonResponse,
  mockFetch,
  notFoundResponse,
  qbBill,
  qbInvoice,
  qbItem,
  queryResponse,
  rejectionOf,
  respondWith,
  useQuickBooksTestEnv,
} from './helpers.js'

const ITEM_QUERY = 'select * from Item where Active = true STARTPOSITION 1 MAXRESULTS 1000'

/** A valid receivable invoice input. */
const receivable = (extra: Partial<AccountingInvoiceInput> = {}): AccountingInvoiceInput => ({
  type: 'receivable',
  contactId: 'customer:58',
  lineItems: [
    {
      description: 'Pro plan — December',
      quantity: 1,
      unitAmount: 49.95,
      accountCode: '79',
      taxType: 'TAX',
    },
  ],
  dueDate: '2026-12-31',
  reference: 'order_1234',
  status: 'authorised',
  ...extra,
})

/** A valid payable invoice (bill) input. */
const payable = (extra: Partial<AccountingInvoiceInput> = {}): AccountingInvoiceInput => ({
  type: 'payable',
  contactId: 'vendor:12',
  lineItems: [{ description: 'Hosting — December', quantity: 3, unitAmount: 40, accountCode: '7' }],
  dueDate: '2027-01-16',
  reference: 'SUP-881',
  ...extra,
})

describe('createInvoice', () => {
  useQuickBooksTestEnv()

  describe('receivable (QuickBooks Invoice)', () => {
    it('posts each line through the sales item for its income account and maps the answer', async () => {
      respondWith(
        queryResponse('Item', [qbItem('1', 'Service', '79')]),
        entityResponse('Invoice', qbInvoice()),
      )

      const invoice = await createInvoice(receivable({ currencyCode: 'usd' }), {})

      expect(callLines()).toEqual([`GET /query ${ITEM_QUERY}`, 'POST /invoice'])
      expect(callAt(1).body).toEqual({
        CustomerRef: { value: '58' },
        Line: [
          {
            DetailType: 'SalesItemLineDetail',
            Amount: 49.95,
            Description: 'Pro plan — December',
            SalesItemLineDetail: {
              ItemRef: { value: '1' },
              Qty: 1,
              UnitPrice: 49.95,
              TaxCodeRef: { value: 'TAX' },
            },
          },
        ],
        GlobalTaxCalculation: 'TaxExcluded',
        DueDate: '2026-12-31',
        CurrencyRef: { value: 'USD' },
        DocNumber: 'AUTO_GENERATE',
        CustomerMemo: { value: 'order_1234' },
      })
      expect(invoice).toEqual({
        id: 'invoice:129',
        invoiceNumber: '1037',
        type: 'receivable',
        status: 'authorised',
        contactId: 'customer:58',
        contactName: 'Ada Lovelace Ltd',
        currencyCode: 'USD',
        issueDate: '2026-12-17',
        dueDate: '2026-12-31',
        subtotal: 49.95,
        totalTax: 4.12,
        total: 54.07,
        amountDue: 54.07,
        lineItems: [
          {
            description: 'Pro plan — December',
            quantity: 1,
            unitAmount: 49.95,
            accountCode: '79',
            taxType: 'TAX',
          },
        ],
      })
    })

    it('creates an open invoice when status is left out', async () => {
      respondWith(
        queryResponse('Item', [qbItem('1', 'Service', '79')]),
        entityResponse('Invoice', qbInvoice()),
      )

      const { status: _status, ...withoutStatus } = receivable()
      await createInvoice(withoutStatus, {})

      expect(callLines()[1]).toBe('POST /invoice')
    })

    it('prefers a Service item, then the lowest id, and never an inventory item or one for another account', async () => {
      respondWith(
        queryResponse('Item', [
          qbItem('2', 'Inventory', '79'),
          qbItem('3', 'NonInventory', '79'),
          qbItem('40', 'Service', '79'),
          qbItem('9', 'Service', '79'),
          qbItem('5', 'Service', '80'),
          qbItem('6', 'Group', undefined),
          qbItem('1', 'Service', '79', { Active: false }),
          qbItem('7', 'NonInventory', '81'),
        ]),
        entityResponse('Invoice', qbInvoice()),
      )

      await createInvoice(
        receivable({
          lineItems: [
            { description: 'A', quantity: 1, unitAmount: 1, accountCode: '79' },
            { description: 'B', quantity: 1, unitAmount: 1, accountCode: '81' },
          ],
        }),
        {},
      )

      const lines = (callAt(1).body as { Line: { SalesItemLineDetail: { ItemRef: unknown } }[] })
        .Line
      expect(lines.map((line) => line.SalesItemLineDetail.ItemRef)).toEqual([
        { value: '9' },
        { value: '7' },
      ])
    })

    it('rounds the line amount to cents while keeping the exact unit price', async () => {
      respondWith(
        queryResponse('Item', [qbItem('1', 'Service', '79')]),
        entityResponse('Invoice', qbInvoice()),
      )

      await createInvoice(
        receivable({
          lineItems: [
            { description: 'Hours', quantity: 3, unitAmount: 12.3456, accountCode: '79' },
          ],
        }),
        {},
      )

      expect(callAt(1).body).toMatchObject({
        Line: [{ Amount: 37.04, SalesItemLineDetail: { Qty: 3, UnitPrice: 12.3456 } }],
      })
    })

    it('throws a TypeError naming the fix when no sales item posts to the account, without creating anything', async () => {
      respondWith(
        queryResponse('Item', [qbItem('2', 'Inventory', '79'), qbItem('3', 'Service', '80')]),
      )

      const error = await rejectionOf(() => createInvoice(receivable(), {}))

      expect(error).toBeInstanceOf(TypeError)
      expect((error as Error).message).toMatch(
        /lineItems\[0\]\.accountCode "79" has no active Service or Non-inventory product posting to it.*Products and services/,
      )
      expect(callLines()).toEqual([`GET /query ${ITEM_QUERY}`])
    })

    it('leaves out the customer message when there is no reference', async () => {
      respondWith(
        queryResponse('Item', [qbItem('1', 'Service', '79')]),
        entityResponse('Invoice', qbInvoice()),
      )

      await createInvoice(receivable({ reference: '   ' }), {})

      expect(callAt(1).body).not.toHaveProperty('CustomerMemo')
      expect(callAt(1).body).toMatchObject({ DocNumber: 'AUTO_GENERATE' })
    })
  })

  describe('payable (QuickBooks Bill)', () => {
    it('posts each line straight to its account, with the reference as the bill number', async () => {
      respondWith(entityResponse('Bill', qbBill()))

      const bill = await createInvoice(
        payable({
          lineItems: [
            {
              description: 'Hosting — December',
              quantity: 3,
              unitAmount: 40,
              accountCode: '7',
              taxType: 'NON',
            },
          ],
        }),
        {},
      )

      expect(callLines()).toEqual(['POST /bill'])
      expect(callAt(0).body).toEqual({
        VendorRef: { value: '12' },
        Line: [
          {
            DetailType: 'AccountBasedExpenseLineDetail',
            Amount: 120,
            Description: 'Hosting — December',
            AccountBasedExpenseLineDetail: {
              AccountRef: { value: '7' },
              TaxCodeRef: { value: 'NON' },
            },
          },
        ],
        GlobalTaxCalculation: 'TaxExcluded',
        DueDate: '2027-01-16',
        DocNumber: 'SUP-881',
      })
      expect(bill).toEqual({
        id: 'bill:57',
        invoiceNumber: 'SUP-881',
        type: 'payable',
        status: 'authorised',
        contactId: 'vendor:12',
        contactName: 'Cloud Hosting Co',
        currencyCode: 'USD',
        issueDate: '2026-12-17',
        dueDate: '2027-01-16',
        total: 120,
        amountDue: 120,
        lineItems: [
          {
            description: 'Hosting — December',
            quantity: 1,
            unitAmount: 120,
            accountCode: '7',
            taxType: 'NON',
          },
        ],
      })
    })

    it('leaves out the bill number when there is no reference', async () => {
      respondWith(entityResponse('Bill', qbBill()))

      await createInvoice(payable({ reference: undefined }), {})

      expect(callAt(0).body).not.toHaveProperty('DocNumber')
    })
  })

  it('throws QuickBooksApiError when QuickBooks rejects the invoice', async () => {
    respondWith(
      queryResponse('Item', [qbItem('1', 'Service', '79')]),
      faultResponse(400, '6000', 'A business validation error has occurred', 'Invalid currency'),
    )

    const error = await rejectionOf(() => createInvoice(receivable(), {}))

    expect(error).toBeInstanceOf(QuickBooksApiError)
    expect(error).toMatchObject({ status: 400, code: '6000', operation: 'createInvoice' })
    expect(trackBondFailure).toHaveBeenCalledWith(
      expect.objectContaining({ operation: 'createInvoice', error: { name: 'QuickBooksHttp400' } }),
    )
  })

  it('rejects a created record it cannot read', async () => {
    respondWith(entityResponse('Bill', { Id: '57' }))

    const error = await rejectionOf(() => createInvoice(payable(), {}))

    expect((error as Error).message).toMatch(/not a readable Bill/)
  })

  describe('validation', () => {
    const line = { description: 'A', quantity: 1, unitAmount: 1, accountCode: '79' }

    it.each([
      ['a missing invoice', undefined, /needs an invoice object/],
      ['an unknown type', receivable({ type: 'sale' as never }), /type must be 'receivable'/],
      [
        'a vendor id on a sales invoice',
        receivable({ contactId: 'vendor:12' }),
        /contactId for a receivable invoice must be a QuickBooks customer id \('customer:58'/,
      ],
      [
        'a customer id on a bill',
        payable({ contactId: 'customer:58' }),
        /contactId for a payable invoice must be a QuickBooks vendor id \('vendor:58'.*isSupplier: true/,
      ],
      ['a bare id', receivable({ contactId: '58' }), /must be a QuickBooks customer id/],
      ['no lines', receivable({ lineItems: [] }), /at least one line item/],
      ['a non-object line', receivable({ lineItems: ['x' as never] }), /lineItems\[0\] must be/],
      [
        'an empty description',
        receivable({ lineItems: [{ ...line, description: ' ' }] }),
        /lineItems\[0\]\.description must be a non-empty string/,
      ],
      [
        'a description over 4000 characters',
        receivable({ lineItems: [{ ...line, description: 'a'.repeat(4001) }] }),
        /at most 4000 characters/,
      ],
      [
        'a string quantity',
        receivable({ lineItems: [{ ...line, quantity: '1' as never }] }),
        /quantity must be a finite number/,
      ],
      [
        'an infinite unit amount',
        receivable({ lineItems: [{ ...line, unitAmount: Infinity }] }),
        /unitAmount must be a finite number in currency units before tax/,
      ],
      [
        'a missing account code on a sales line',
        receivable({ lineItems: [{ description: 'A', quantity: 1, unitAmount: 1 }] }),
        /accountCode must be the id of the QuickBooks Income account.*listAccounts\(\).*type 'Income'/,
      ],
      [
        'a missing account code on a bill line',
        payable({ lineItems: [{ description: 'A', quantity: 1, unitAmount: 1 }] }),
        /accountCode must be the id of the QuickBooks Expense account/,
      ],
      [
        'an account code that is not an id',
        receivable({ lineItems: [{ ...line, accountCode: '200 Sales' }] }),
        /got "200 Sales"/,
      ],
      [
        'an empty tax type',
        receivable({ lineItems: [{ ...line, taxType: '' }] }),
        /taxType must be a non-empty QuickBooks tax code/,
      ],
      [
        'a draft',
        receivable({ status: 'draft' }),
        /no draft invoices.*Keep the draft in your own app/,
      ],
      [
        "the American 'authorized'",
        receivable({ status: 'authorized' as never }),
        /spelled 'authorised'/,
      ],
      ['a bad due date', receivable({ dueDate: '2026-02-30' }), /dueDate must be a calendar date/],
      ['a bad currency', receivable({ currencyCode: 'US Dollar' }), /ISO 4217/],
      [
        'a non-string reference',
        receivable({ reference: 5 as never }),
        /reference must be a string/,
      ],
      [
        'a bill number over 21 characters',
        payable({ reference: 'x'.repeat(22) }),
        /bill number, at most 21 characters/,
      ],
      [
        'a customer message over 1000 characters',
        receivable({ reference: 'x'.repeat(1001) }),
        /at most 1000 characters/,
      ],
    ])('refuses %s without calling QuickBooks', async (_label, input, message) => {
      const error = await rejectionOf(() => createInvoice(input as never, {}))

      expect(error).toBeInstanceOf(TypeError)
      expect((error as Error).message).toMatch(message)
      expect(mockFetch).not.toHaveBeenCalled()
    })
  })
})

describe('getInvoice', () => {
  useQuickBooksTestEnv()

  it('reads an invoice by its invoice id', async () => {
    respondWith(entityResponse('Invoice', qbInvoice()))

    await expect(getInvoice('invoice:129', {})).resolves.toMatchObject({
      id: 'invoice:129',
      type: 'receivable',
    })
    expect(callLines()).toEqual(['GET /invoice/129'])
  })

  it('reads a bill by its bill id', async () => {
    respondWith(entityResponse('Bill', qbBill()))

    await expect(getInvoice('bill:57', {})).resolves.toMatchObject({
      id: 'bill:57',
      type: 'payable',
    })
    expect(callLines()).toEqual(['GET /bill/57'])
  })

  it.each(['129', '1037', 'customer:58', 'invoice:x', "invoice:1' OR '1'='1", ''])(
    'resolves null for %j without calling QuickBooks',
    async (id) => {
      await expect(getInvoice(id, {})).resolves.toBeNull()
      expect(mockFetch).not.toHaveBeenCalled()
    },
  )

  it('resolves null for a missing or deleted record (fault 610 or 404), without telemetry', async () => {
    respondWith(notFoundResponse(), jsonResponse(404))

    await expect(getInvoice('invoice:999', {})).resolves.toBeNull()
    await expect(getInvoice('bill:999', {})).resolves.toBeNull()
    expect(trackBondFailure).not.toHaveBeenCalled()
  })

  it('throws any other 400', async () => {
    respondWith(faultResponse(400, '2500', 'Invalid Reference Id'))

    const error = await rejectionOf(() => getInvoice('invoice:129', {}))

    expect(error).toMatchObject({ status: 400, code: '2500', operation: 'getInvoice' })
  })

  describe('status', () => {
    it.each([
      ['a balance due', { TotalAmt: 54.07, Balance: 54.07 }, 'authorised'],
      ['a partly paid balance', { TotalAmt: 54.07, Balance: 4.07 }, 'authorised'],
      ['nothing due', { TotalAmt: 54.07, Balance: 0 }, 'paid'],
      ['a zeroed (voided) total', { TotalAmt: 0, Balance: 0, PrivateNote: 'Voided' }, 'voided'],
    ])('reads %s as %s', async (_label, fields, status) => {
      respondWith(entityResponse('Invoice', qbInvoice(fields)))

      await expect(getInvoice('invoice:129', {})).resolves.toMatchObject({ status })
    })
  })

  describe('mapping', () => {
    it('derives subtotal from the total and tax, and leaves both out without tax detail', async () => {
      const { TxnTaxDetail: _tax, ...withoutTax } = qbBill()
      respondWith(
        entityResponse('Invoice', qbInvoice({ TotalAmt: 110, TxnTaxDetail: { TotalTax: 10 } })),
        entityResponse('Bill', withoutTax),
      )

      const invoice = await getInvoice('invoice:129', {})
      const bill = await getInvoice('bill:57', {})

      expect(invoice).toMatchObject({ subtotal: 100, totalTax: 10, total: 110 })
      expect(bill).not.toHaveProperty('subtotal')
      expect(bill).not.toHaveProperty('totalTax')
      expect(bill).toMatchObject({ total: 120 })
    })

    it('maps every kind of line, skipping the subtotal line', async () => {
      respondWith(
        entityResponse(
          'Invoice',
          qbInvoice({
            Line: [
              {
                Description: 'Hours',
                Amount: 30,
                DetailType: 'SalesItemLineDetail',
                SalesItemLineDetail: { ItemRef: { value: '1' }, Qty: 2, UnitPrice: 15 },
              },
              {
                Description: 'Setup',
                Amount: 25,
                DetailType: 'SalesItemLineDetail',
                SalesItemLineDetail: { ItemRef: { value: '1' } },
              },
              {
                Description: 'Thanks for your business',
                DetailType: 'DescriptionOnly',
                DescriptionOnly: {},
              },
              {
                Description: 'Loyalty discount',
                Amount: 5,
                DetailType: 'DiscountLineDetail',
                DiscountLineDetail: { PercentBased: false },
              },
              { Amount: 50, DetailType: 'SubTotalLineDetail', SubTotalLineDetail: {} },
              {
                Description: 'Bundle',
                Amount: 12,
                DetailType: 'GroupLineDetail',
                GroupLineDetail: {},
              },
              {
                Description: 'Parts',
                Amount: 8,
                DetailType: 'ItemBasedExpenseLineDetail',
                ItemBasedExpenseLineDetail: { ItemRef: { value: '4' }, Qty: 4, UnitPrice: 2 },
              },
            ],
          }),
        ),
      )

      const invoice = await getInvoice('invoice:129', {})

      expect(invoice?.lineItems).toEqual([
        { description: 'Hours', quantity: 2, unitAmount: 15 },
        { description: 'Setup', quantity: 1, unitAmount: 25 },
        { description: 'Thanks for your business', quantity: 0, unitAmount: 0 },
        { description: 'Loyalty discount', quantity: 1, unitAmount: -5 },
        { description: 'Bundle', quantity: 1, unitAmount: 12 },
        { description: 'Parts', quantity: 4, unitAmount: 2 },
      ])
    })

    it.each([
      ['no customer', { CustomerRef: undefined }],
      ['no total', { TotalAmt: undefined }],
      ['no balance', { Balance: 'x' }],
      ['lines that are not a list', { Line: {} }],
      ['a line that is not an object', { Line: ['x'] }],
    ])('rejects an invoice with %s as unreadable', async (_label, fields) => {
      respondWith(entityResponse('Invoice', qbInvoice(fields)))

      const error = await rejectionOf(() => getInvoice('invoice:129', {}))

      expect((error as Error).message).toMatch(/not a readable Invoice/)
      expect(trackBondFailure).toHaveBeenCalledWith(
        expect.objectContaining({ error: { name: 'QuickBooksInvalidResponse' } }),
      )
    })
  })
})

describe('listInvoices', () => {
  useQuickBooksTestEnv()

  it("lists one customer's invoices, 100 per page", async () => {
    respondWith(queryResponse('Invoice', [qbInvoice(), qbInvoice({ Id: '130' })]))

    const invoices = await listInvoices({ contactId: 'customer:58', page: 3 }, {})

    expect(callLines()).toEqual([
      "GET /query select * from Invoice where CustomerRef = '58' STARTPOSITION 201 MAXRESULTS 100",
    ])
    expect(invoices.map((invoice) => invoice.id)).toEqual(['invoice:129', 'invoice:130'])
  })

  it("lists one vendor's bills", async () => {
    respondWith(queryResponse('Bill', [qbBill()]))

    const bills = await listInvoices({ contactId: 'vendor:12', status: 'paid' }, {})

    expect(callLines()).toEqual([
      "GET /query select * from Bill where Balance = '0' AND TotalAmt > '0' AND VendorRef = '12' STARTPOSITION 1 MAXRESULTS 100",
    ])
    expect(bills[0]?.type).toBe('payable')
  })

  it.each([
    ['authorised', "Balance > '0'"],
    [' Paid ', "Balance = '0' AND TotalAmt > '0'"],
    ['VOIDED', "TotalAmt = '0'"],
  ])('filters status %j with the same rule the status is read by', async (status, where) => {
    respondWith(queryResponse('Invoice', []))

    await listInvoices({ status, contactId: 'customer:58' }, {})

    expect(callAt(0).statement).toBe(
      `select * from Invoice where ${where} AND CustomerRef = '58' STARTPOSITION 1 MAXRESULTS 100`,
    )
  })

  it.each(['draft', 'submitted'])(
    'returns no %s invoices, without calling QuickBooks (it has none)',
    async (status) => {
      await expect(listInvoices({ status }, {})).resolves.toEqual([])
      expect(mockFetch).not.toHaveBeenCalled()
    },
  )

  it('without a contact, pages through every invoice first, then every bill', async () => {
    respondWith(
      countResponse(250),
      queryResponse('Invoice', [qbInvoice()]),
      countResponse(250),
      queryResponse('Invoice', [qbInvoice()]),
      countResponse(250),
      queryResponse('Bill', [qbBill()]),
      countResponse(250),
      queryResponse('Bill', []),
    )

    const page1 = await listInvoices({ status: 'authorised' }, {})
    const page3 = await listInvoices({ status: 'authorised', page: 3 }, {})
    const page4 = await listInvoices({ status: 'authorised', page: 4 }, {})
    const page5 = await listInvoices({ status: 'authorised', page: 5 }, {})

    expect(callLines()).toEqual([
      "GET /query select count(*) from Invoice where Balance > '0'",
      "GET /query select * from Invoice where Balance > '0' STARTPOSITION 1 MAXRESULTS 100",
      "GET /query select count(*) from Invoice where Balance > '0'",
      "GET /query select * from Invoice where Balance > '0' STARTPOSITION 201 MAXRESULTS 100",
      "GET /query select count(*) from Invoice where Balance > '0'",
      "GET /query select * from Bill where Balance > '0' STARTPOSITION 1 MAXRESULTS 100",
      "GET /query select count(*) from Invoice where Balance > '0'",
      "GET /query select * from Bill where Balance > '0' STARTPOSITION 101 MAXRESULTS 100",
    ])
    expect(page1[0]?.id).toBe('invoice:129')
    expect(page3[0]?.id).toBe('invoice:129')
    expect(page4[0]?.id).toBe('bill:57')
    expect(page5).toEqual([])
  })

  it('without a contact or invoices, starts with the bills', async () => {
    respondWith(countResponse(0), queryResponse('Bill', [qbBill()]))

    const page1 = await listInvoices(undefined, {})

    expect(callLines()).toEqual([
      'GET /query select count(*) from Invoice',
      'GET /query select * from Bill STARTPOSITION 1 MAXRESULTS 100',
    ])
    expect(page1[0]?.id).toBe('bill:57')
  })

  it('rejects an unreadable row', async () => {
    respondWith(queryResponse('Invoice', [{ Id: '1' }]))

    const error = await rejectionOf(() => listInvoices({ contactId: 'customer:58' }, {}))

    expect((error as Error).message).toMatch(/not a readable Invoice/)
  })

  it.each([
    ['options that are not an object', 'authorised', /options must be an object/],
    ['an unknown status', { status: 'open' }, /status must be 'draft', 'submitted', 'authorised'/],
    ["the American 'authorized'", { status: 'authorized' }, /spelled 'authorised'/],
    ['a non-string status', { status: 1 }, /status must be/],
    ['a bare contact id', { contactId: '58' }, /contactId must be a contact id/],
    [
      'an injected contact id',
      { contactId: "customer:58' OR '1'='1" },
      /contactId must be a contact id/,
    ],
    ['page 0', { page: 0 }, /page must be an integer from 1/],
    ['a fractional page', { page: 1.5 }, /page must be an integer from 1/],
    ['a page past the limit', { page: 1_000_001 }, /page must be an integer from 1 to 1000000/],
  ])('refuses %s without calling QuickBooks', async (_label, options, message) => {
    const error = await rejectionOf(() => listInvoices(options as never, {}))

    expect(error).toBeInstanceOf(TypeError)
    expect((error as Error).message).toMatch(message)
    expect(mockFetch).not.toHaveBeenCalled()
  })
})
