/**
 * Tests for the mapping between core tax types and AvaTax's wire format.
 *
 * @module
 */

import { describe, expect, it } from 'vitest'

import type { TaxCalculationInput } from '@molecule/api-tax'

import {
  AVALARA_DEFAULT_CUSTOMER_CODE,
  AVALARA_DEFAULT_SHIPPING_TAX_CODE,
  AVALARA_SHIPPING_LINE_NUMBER,
  type AvalaraTransactionRequest,
  parseAvalaraRate,
  parseAvalaraTransaction,
  toAvalaraRateRequest,
  toAvalaraTransactionRequest,
} from '../index.js'

/** The settings every mapping test uses. */
const SETTINGS = { date: '2026-12-17' }

/** A core order shipped from Washington to California. */
const ORDER: TaxCalculationInput = {
  from: {
    country: 'US',
    state: 'WA',
    zip: '98110',
    city: 'Bainbridge Island',
    street: '100 Ravine Lane NE',
  },
  to: {
    country: 'US',
    state: 'CA',
    zip: '92612',
    city: 'Irvine',
    street: '18300 Von Karman Ave',
  },
  shipping: 5,
  lineItems: [{ id: 'sku-1', quantity: 2, unitPrice: 50, productTaxCode: 'P0000000' }],
}

/** The AvaTax body `ORDER` maps to. */
const ORDER_REQUEST: AvalaraTransactionRequest = {
  type: 'SalesOrder',
  commit: false,
  date: '2026-12-17',
  customerCode: AVALARA_DEFAULT_CUSTOMER_CODE,
  addresses: {
    shipFrom: {
      line1: '100 Ravine Lane NE',
      city: 'Bainbridge Island',
      region: 'WA',
      country: 'US',
      postalCode: '98110',
    },
    shipTo: {
      line1: '18300 Von Karman Ave',
      city: 'Irvine',
      region: 'CA',
      country: 'US',
      postalCode: '92612',
    },
  },
  lines: [
    { number: '1', quantity: 2, amount: 100, taxCode: 'P0000000', ref1: 'sku-1' },
    {
      number: AVALARA_SHIPPING_LINE_NUMBER,
      quantity: 1,
      amount: 5,
      taxCode: AVALARA_DEFAULT_SHIPPING_TAX_CODE,
    },
  ],
}

/**
 * Builds one AvaTax tax detail.
 * @param fields - The fields that differ from a taxable state detail.
 * @returns The detail.
 */
const detail = (fields: Record<string, unknown>): Record<string, unknown> => ({
  country: 'US',
  region: 'CA',
  jurisdictionType: 'State',
  jurisType: 'STA',
  jurisName: 'CALIFORNIA',
  rate: 0.06,
  tax: 6,
  taxableAmount: 100,
  nonTaxableAmount: 0,
  nonTaxableType: 'RateRule',
  isNonPassThru: false,
  sourcing: 'Destination',
  taxType: 'Sales',
  ...fields,
})

/** AvaTax's answer for `ORDER_REQUEST`: goods taxed at 7.75 %, shipping exempt. */
const TRANSACTION_BODY = {
  status: 'Temporary',
  type: 'SalesOrder',
  totalAmount: 105,
  totalExempt: 5,
  totalDiscount: 0,
  totalTax: 7.75,
  totalTaxable: 100,
  totalTaxCalculated: 7.75,
  lines: [
    {
      lineNumber: '1',
      lineAmount: 100,
      quantity: 2,
      tax: 7.75,
      taxableAmount: 100,
      exemptAmount: 0,
      isItemTaxable: true,
      sourcing: 'Destination',
      taxCode: 'P0000000',
      details: [
        detail({}),
        detail({
          jurisdictionType: 'County',
          jurisType: 'CTY',
          jurisName: 'ORANGE',
          rate: 0.0025,
          tax: 0.25,
        }),
        detail({
          jurisdictionType: 'Special',
          jurisType: 'STJ',
          jurisName: 'ORANGE CO LOCAL TAX SL',
          rate: 0.01,
          tax: 1,
        }),
        detail({
          jurisdictionType: 'Special',
          jurisType: 'STJ',
          jurisName: 'ORANGE COUNTY DISTRICT TAX SP',
          rate: 0.005,
          tax: 0.5,
        }),
      ],
    },
    {
      lineNumber: 'shipping',
      lineAmount: 5,
      quantity: 1,
      tax: 0,
      taxableAmount: 0,
      exemptAmount: 5,
      isItemTaxable: false,
      sourcing: 'Destination',
      taxCode: 'FR020100',
      details: [
        detail({
          rate: 0,
          tax: 0,
          taxableAmount: 0,
          nonTaxableAmount: 5,
          nonTaxableType: 'ProductTaxabilityRule',
        }),
      ],
    },
  ],
}

/** AvaTax's `GET /taxrates/bypostalcode` answer for 92612. */
const RATE_BODY = {
  totalRate: 0.0775,
  rates: [
    { rate: 0.06, name: 'CALIFORNIA', type: 'State' },
    { rate: 0.0025, name: 'ORANGE', type: 'County' },
    { rate: 0.01, name: 'ORANGE CO LOCAL TAX SL', type: 'Special' },
    { rate: 0.005, name: 'ORANGE COUNTY DISTRICT TAX SP', type: 'Special' },
  ],
}

/**
 * Parses a transaction body, expecting success.
 * @param body - The response body.
 * @param request - The request it answers (default `ORDER_REQUEST`).
 * @returns The mapped result.
 */
const parsedTransaction = (
  body: Record<string, unknown>,
  request: AvalaraTransactionRequest = ORDER_REQUEST,
): ReturnType<typeof parseAvalaraTransaction> & { ok: true } => {
  const parsed = parseAvalaraTransaction(body, request)
  if (!parsed.ok) throw new Error(`expected a parsed answer, got: ${parsed.problem}`)
  return parsed
}

describe('toAvalaraTransactionRequest', () => {
  it('maps a core order to an unrecorded SalesOrder with a shipping line', () => {
    expect(toAvalaraTransactionRequest(ORDER, SETTINGS)).toEqual(ORDER_REQUEST)
  })

  it('subtracts each line discount from the line amount and rounds away float noise', () => {
    const request = toAvalaraTransactionRequest(
      {
        to: ORDER.to,
        shipping: 0,
        lineItems: [
          { quantity: 3, unitPrice: 19.99 },
          { quantity: 2, unitPrice: 10, discount: 4.5 },
          { quantity: 1, unitPrice: 8, discount: 8 },
        ],
      },
      SETTINGS,
    )

    expect(request.lines).toEqual([
      { number: '1', quantity: 3, amount: 59.97 },
      { number: '2', quantity: 2, amount: 15.5 },
      { number: '3', quantity: 1, amount: 0 },
    ])
  })

  it('keeps fractional quantities, which AvaTax accepts', () => {
    const request = toAvalaraTransactionRequest(
      { to: ORDER.to, shipping: 0, lineItems: [{ quantity: 1.5, unitPrice: 4 }] },
      SETTINGS,
    )

    expect(request.lines).toEqual([{ number: '1', quantity: 1.5, amount: 6 }])
  })

  it('sends amount alone as one line and no shipping line for zero shipping', () => {
    const request = toAvalaraTransactionRequest({ to: ORDER.to, amount: 42, shipping: 0 }, SETTINGS)

    expect(request.lines).toEqual([{ number: '1', quantity: 1, amount: 42 }])
    expect(request.addresses).toEqual({ shipTo: ORDER_REQUEST.addresses.shipTo })
  })

  it('uppercases country and state, trims strings and drops blank fields', () => {
    const request = toAvalaraTransactionRequest(
      {
        to: { country: ' us ', state: ' ca ', zip: ' 92612 ', city: '  ', street: '' },
        amount: 10,
        shipping: 0,
        lineItems: [{ id: '  ', quantity: 1, unitPrice: 10, productTaxCode: ' ' }],
      },
      SETTINGS,
    )

    expect(request.addresses.shipTo).toEqual({ region: 'CA', country: 'US', postalCode: '92612' })
    expect(request.lines).toEqual([{ number: '1', quantity: 1, amount: 10 }])
  })

  it('sends customerExemptionType as the entity use code', () => {
    expect(
      toAvalaraTransactionRequest({ ...ORDER, customerExemptionType: ' A ' }, SETTINGS),
    ).toMatchObject({ entityUseCode: 'A' })
    expect(toAvalaraTransactionRequest(ORDER, SETTINGS)).not.toHaveProperty('entityUseCode')
  })

  it.each([
    ['wholesale', "'G' (resale)"],
    ['government', "'A' (federal government)"],
    ['marketplace', 'AvaTax has no marketplace entity use code'],
    ['other', "'L' (other)"],
    ['non_exempt', 'omit customerExemptionType'],
  ])('refuses the TaxJar exemption type %j, naming what to send instead', (type, hint) => {
    expect(() =>
      toAvalaraTransactionRequest({ ...ORDER, customerExemptionType: type }, SETTINGS),
    ).toThrow(TypeError)
    expect(() =>
      toAvalaraTransactionRequest({ ...ORDER, customerExemptionType: type }, SETTINGS),
    ).toThrow(hint)
  })

  it('uses the shipping tax code and customer code it is given', () => {
    const request = toAvalaraTransactionRequest(ORDER, {
      ...SETTINGS,
      shippingTaxCode: 'FR020200',
      customerCode: 'cust-42',
    })

    expect(request.customerCode).toBe('cust-42')
    expect(request.lines.at(-1)).toMatchObject({ number: 'shipping', taxCode: 'FR020200' })
  })

  it.each([
    [42.5, 'after line discounts'],
    [50, 'before line discounts'],
    [42.51, 'within half a cent per line'],
  ])('accepts amount %s beside lineItems (%s)', (amount) => {
    expect(() =>
      toAvalaraTransactionRequest(
        {
          to: ORDER.to,
          amount,
          shipping: 0,
          lineItems: [
            { quantity: 2, unitPrice: 15, discount: 7.5 },
            { quantity: 1, unitPrice: 20 },
          ],
        },
        SETTINGS,
      ),
    ).not.toThrow()
  })

  it('refuses an amount that disagrees with lineItems instead of dropping it', () => {
    expect(() =>
      toAvalaraTransactionRequest(
        { to: ORDER.to, amount: 3000, shipping: 0, lineItems: [{ quantity: 2, unitPrice: 15 }] },
        SETTINGS,
      ),
    ).toThrow(
      /amount \(3000\) matches neither the lineItems total after line discounts \(30\) nor before them \(30\)/,
    )
  })

  it.each([
    [{ country: 'US', state: 'CA' }, /AvaTax needs to\.zip for a US destination/],
    [{ country: 'US', zip: '92612' }, /AvaTax needs to\.state for a US destination/],
    [{ country: 'CA', zip: 'V5K 0A1' }, /AvaTax needs to\.state for a Canadian destination/],
    [
      { country: 'US', state: 'CA', zip: '9261' },
      /to\.zip must be a 5-digit US ZIP code or ZIP\+4/,
    ],
    [{ country: 'GB', zip: 'SW1A 1AA ??' }, /to\.zip must be a postal code of up to 11/],
  ])('refuses destination %j before any request', (to, message) => {
    expect(() => toAvalaraTransactionRequest({ ...ORDER, to }, SETTINGS)).toThrow(message)
  })

  it('accepts a destination outside the US and Canada without a state', () => {
    const request = toAvalaraTransactionRequest(
      { ...ORDER, to: { country: 'de', zip: '10115' } },
      SETTINGS,
    )

    expect(request.addresses.shipTo).toEqual({ country: 'DE', postalCode: '10115' })
  })

  it.each([
    ['to.street', { ...ORDER, to: { ...ORDER.to, street: 'x'.repeat(51) } }],
    ['from.city', { ...ORDER, from: { country: 'US', city: 'x'.repeat(51) } }],
    [
      'lineItems[0].productTaxCode',
      { ...ORDER, lineItems: [{ quantity: 1, unitPrice: 1, productTaxCode: 'P'.repeat(26) }] },
    ],
    [
      'lineItems[0].id',
      { ...ORDER, lineItems: [{ id: 'i'.repeat(251), quantity: 1, unitPrice: 1 }] },
    ],
    ['customerExemptionType', { ...ORDER, customerExemptionType: 'E'.repeat(26) }],
  ])('refuses %s longer than AvaTax allows', (path, input) => {
    expect(() => toAvalaraTransactionRequest(input, SETTINGS)).toThrow(RangeError)
    expect(() => toAvalaraTransactionRequest(input, SETTINGS)).toThrow(`${path} must be at most`)
  })

  it('refuses a malformed date, customer code or shipping tax code', () => {
    expect(() => toAvalaraTransactionRequest(ORDER, { date: '17/12/2026' })).toThrow(
      /date must be YYYY-MM-DD/,
    )
    expect(() => toAvalaraTransactionRequest(ORDER, { ...SETTINGS, customerCode: ' ' })).toThrow(
      /customerCode must be a non-empty string/,
    )
    expect(() =>
      toAvalaraTransactionRequest(ORDER, { ...SETTINGS, shippingTaxCode: 'F'.repeat(26) }),
    ).toThrow(/shippingTaxCode must be at most 25 characters/)
  })
})

describe('toAvalaraRateRequest', () => {
  it('builds a US five-digit ZIP lookup, cutting a ZIP+4', () => {
    expect(toAvalaraRateRequest({ zip: ' 92612 ', country: 'us' })).toEqual({
      postalCode: '92612',
      country: 'US',
    })
    expect(toAvalaraRateRequest({ zip: '92612-1234', country: 'US', state: 'CA' })).toEqual({
      postalCode: '92612',
      country: 'US',
    })
  })

  it('refuses a country other than the US', () => {
    expect(() => toAvalaraRateRequest({ zip: 'V5K 0A1', country: 'CA' })).toThrow(
      /AvaTax rate lookups cover US ZIP codes only, got country "CA"/,
    )
  })

  it('refuses a malformed ZIP code', () => {
    expect(() => toAvalaraRateRequest({ zip: '9261', country: 'US' })).toThrow(
      /address\.zip must be a 5-digit US ZIP code/,
    )
  })
})

describe('parseAvalaraTransaction', () => {
  it('maps the totals, nexus, freight taxability, source and breakdown', () => {
    expect(parsedTransaction(TRANSACTION_BODY).value).toEqual({
      orderTotalAmount: 105,
      taxableAmount: 100,
      amountToCollect: 7.75,
      rate: 0.0775,
      hasNexus: true,
      freightTaxable: false,
      taxSource: 'destination',
      breakdown: {
        stateTaxCollectable: 6,
        countyTaxCollectable: 0.25,
        specialTaxCollectable: 1.5,
      },
    })
  })

  it('reports freightTaxable when AvaTax taxed part of the shipping line', () => {
    const [goods, shipping] = TRANSACTION_BODY.lines
    const body = {
      ...TRANSACTION_BODY,
      totalTax: 8.14,
      totalTaxable: 105,
      lines: [
        goods,
        {
          ...shipping,
          tax: 0.39,
          taxableAmount: 5,
          details: [detail({ rate: 0.0775, tax: 0.39, taxableAmount: 5 })],
        },
      ],
    }

    expect(parsedTransaction(body).value).toMatchObject({
      freightTaxable: true,
      rate: 0.07752381,
      breakdown: { stateTaxCollectable: 6.39 },
    })
  })

  it('resolves hasNexus false when every jurisdiction was excluded for lack of nexus', () => {
    const body = {
      totalAmount: 105,
      totalTaxable: 0,
      totalTax: 0,
      lines: TRANSACTION_BODY.lines.map((line) => ({
        ...line,
        tax: 0,
        taxableAmount: 0,
        details: [detail({ rate: 0, tax: 0, taxableAmount: 0, nonTaxableType: 'NexusRule' })],
      })),
    }

    expect(parsedTransaction(body).value).toMatchObject({
      amountToCollect: 0,
      rate: 0,
      hasNexus: false,
      freightTaxable: false,
    })
  })

  it('resolves hasNexus false when AvaTax reported no jurisdiction at all', () => {
    const body = {
      totalAmount: 42,
      totalTaxable: 0,
      totalTax: 0,
      lines: [{ lineNumber: '1', lineAmount: 42, tax: 0, taxableAmount: 0, details: [] }],
    }
    const request = { ...ORDER_REQUEST, lines: [{ number: '1', quantity: 1, amount: 42 }] }

    const { value } = parsedTransaction(body, request)

    expect(value).toEqual({
      orderTotalAmount: 42,
      taxableAmount: 0,
      amountToCollect: 0,
      rate: 0,
      hasNexus: false,
      freightTaxable: false,
    })
  })

  it('keeps hasNexus true for an exempt customer in a nexus state', () => {
    const body = {
      ...TRANSACTION_BODY,
      totalTax: 0,
      totalTaxable: 0,
      lines: [
        {
          ...TRANSACTION_BODY.lines[0],
          details: [detail({ tax: 0, taxableAmount: 0, nonTaxableType: 'ExemptEntityRule' })],
        },
        TRANSACTION_BODY.lines[1],
      ],
    }

    expect(parsedTransaction(body).value).toMatchObject({ hasNexus: true, amountToCollect: 0 })
  })

  it('leaves non-passthrough taxes out of the breakdown and reads the deprecated jurisType', () => {
    const body = {
      ...TRANSACTION_BODY,
      lines: [
        {
          ...TRANSACTION_BODY.lines[0],
          details: [
            { jurisType: 'CIT', tax: 0.4 },
            detail({ jurisdictionType: 'City', tax: 9, isNonPassThru: true }),
            detail({ jurisdictionType: 'Country', tax: 3 }),
          ],
        },
        TRANSACTION_BODY.lines[1],
      ],
    }

    expect(parsedTransaction(body).value.breakdown).toEqual({
      cityTaxCollectable: 0.4,
      stateTaxCollectable: 0,
    })
  })

  it('omits taxSource when the lines disagree or are mixed', () => {
    const [goods, shipping] = TRANSACTION_BODY.lines
    expect(
      parsedTransaction({
        ...TRANSACTION_BODY,
        lines: [goods, { ...shipping, sourcing: 'Origin' }],
      }).value,
    ).not.toHaveProperty('taxSource')
    expect(
      parsedTransaction({
        ...TRANSACTION_BODY,
        lines: [
          { ...goods, sourcing: 'Mixed' },
          { ...shipping, sourcing: 'Mixed' },
        ],
      }).value,
    ).not.toHaveProperty('taxSource')
    expect(
      parsedTransaction({
        ...TRANSACTION_BODY,
        lines: [
          { ...goods, sourcing: 'Origin' },
          { ...shipping, sourcing: 'Origin' },
        ],
      }).value.taxSource,
    ).toBe('origin')
  })

  it.each([
    [{ totalAmount: undefined }, 'totalAmount is missing'],
    [{ totalAmount: '105' }, 'totalAmount is missing'],
    [{ totalTaxable: -1 }, 'totalTaxable is missing'],
    [{ totalTax: null }, 'totalTax is missing'],
    [{ lines: undefined }, 'lines is missing'],
    [{ lines: [null] }, 'lines is missing'],
    [{ lines: [TRANSACTION_BODY.lines[0]] }, "the shipping line 'shipping' is missing"],
    [
      { lines: [TRANSACTION_BODY.lines[0], { ...TRANSACTION_BODY.lines[1], taxableAmount: 'x' }] },
      'the shipping line taxableAmount is missing',
    ],
  ])('reports a malformed answer %j instead of a zero tax', (fields, problem) => {
    const parsed = parseAvalaraTransaction({ ...TRANSACTION_BODY, ...fields }, ORDER_REQUEST)

    expect(parsed.ok).toBe(false)
    if (!parsed.ok) expect(parsed.problem).toContain(problem)
  })
})

describe('parseAvalaraRate', () => {
  it('maps the total rate and sums each jurisdiction type', () => {
    expect(parseAvalaraRate(RATE_BODY, { postalCode: '92612', country: 'US' })).toEqual({
      ok: true,
      value: {
        country: 'US',
        zip: '92612',
        combinedRate: 0.0775,
        stateRate: 0.06,
        countyRate: 0.0025,
      },
    })
  })

  it('sums several entries of one type', () => {
    const parsed = parseAvalaraRate(
      {
        totalRate: 0.0925,
        rates: [
          { rate: 0.065, type: 'State' },
          { rate: 0.01, type: 'City' },
          { rate: 0.0175, type: 'City' },
        ],
      },
      { postalCode: '98101', country: 'US' },
    )

    expect(parsed).toMatchObject({ ok: true, value: { stateRate: 0.065, cityRate: 0.0275 } })
  })

  it.each([
    [{}, 'totalRate is missing'],
    [{ totalRate: 7.75 }, 'totalRate is missing or not a fraction from 0 to 1'],
    [{ totalRate: 0.0775, rates: [{ type: 'State', rate: '0.06' }] }, 'a State entry of rates'],
  ])('reports a malformed answer %j', (body, problem) => {
    const parsed = parseAvalaraRate(body, { postalCode: '92612', country: 'US' })

    expect(parsed.ok).toBe(false)
    if (!parsed.ok) expect(parsed.problem).toContain(problem)
  })
})
