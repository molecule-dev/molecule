/**
 * Tests for the TaxJar request builders and response parsers.
 *
 * @module
 */

import { describe, expect, it } from 'vitest'

import type { TaxCalculationInput } from '@molecule/api-tax'

import {
  parseTaxJarRate,
  parseTaxJarTax,
  TAXJAR_EXEMPTION_TYPES,
  toTaxJarRateRequest,
  toTaxJarTaxesRequest,
} from '../mapping.js'

/** TaxJar's documented `POST /taxes` answer for a Los Angeles order with nexus. */
const NEXUS_TAX = {
  order_total_amount: 16.5,
  shipping: 1.5,
  taxable_amount: 15,
  amount_to_collect: 1.35,
  rate: 0.09,
  has_nexus: true,
  freight_taxable: false,
  tax_source: 'destination',
  jurisdictions: { country: 'US', state: 'CA', county: 'LOS ANGELES', city: 'LOS ANGELES' },
  breakdown: {
    taxable_amount: 15,
    tax_collectable: 1.35,
    combined_tax_rate: 0.09,
    state_taxable_amount: 15,
    state_tax_rate: 0.065,
    state_tax_collectable: 0.98,
    county_taxable_amount: 15,
    county_tax_rate: 0.01,
    county_tax_collectable: 0.15,
    city_taxable_amount: 0,
    city_tax_rate: 0,
    city_tax_collectable: 0,
    special_district_taxable_amount: 15,
    special_tax_rate: 0.015,
    special_district_tax_collectable: 0.22,
  },
}

/** A minimal valid core input with a US destination. */
const US_INPUT: TaxCalculationInput = {
  to: { country: 'US', state: 'CA', zip: '90002' },
  shipping: 1.5,
  amount: 15,
}

describe('toTaxJarTaxesRequest', () => {
  it('maps every field to TaxJar names, uppercasing codes and trimming strings', () => {
    expect(
      toTaxJarTaxesRequest({
        from: {
          country: 'us',
          state: 'ca',
          zip: ' 92093 ',
          city: 'La Jolla',
          street: '9500 Gilman Dr',
        },
        to: {
          country: ' us',
          state: 'ca ',
          zip: '90002-1234',
          city: ' Los Angeles ',
          street: '1335 E 103rd St',
        },
        amount: 15,
        shipping: 1.5,
        customerExemptionType: 'non_exempt',
        lineItems: [
          { id: '1', quantity: 1, unitPrice: 15, discount: 0, productTaxCode: '20010' },
          { quantity: 2, unitPrice: 0.5 },
        ],
      }),
    ).toEqual({
      from_country: 'US',
      from_zip: '92093',
      from_state: 'CA',
      from_city: 'La Jolla',
      from_street: '9500 Gilman Dr',
      to_country: 'US',
      to_zip: '90002-1234',
      to_state: 'CA',
      to_city: 'Los Angeles',
      to_street: '1335 E 103rd St',
      amount: 15,
      shipping: 1.5,
      exemption_type: 'non_exempt',
      line_items: [
        { id: '1', quantity: 1, unit_price: 15, discount: 0, product_tax_code: '20010' },
        { quantity: 2, unit_price: 0.5 },
      ],
    })
  })

  it('omits absent and blank optional fields', () => {
    expect(
      toTaxJarTaxesRequest({
        to: { country: 'DE', city: '  ', zip: '' },
        shipping: 0,
        amount: 10,
        customerExemptionType: ' ',
        lineItems: [],
      }),
    ).toEqual({ to_country: 'DE', amount: 10, shipping: 0 })
  })

  it('accepts a Canadian destination with a province and a spaced postal code', () => {
    expect(
      toTaxJarTaxesRequest({
        to: { country: 'CA', state: 'bc', zip: 'V5K 0A1' },
        shipping: 0,
        amount: 5,
      }),
    ).toMatchObject({ to_country: 'CA', to_state: 'BC', to_zip: 'V5K 0A1' })
  })

  it.each([
    [
      { ...US_INPUT, to: { country: 'US', state: 'CA' } },
      /TaxJar needs to\.zip for a US destination/,
    ],
    [
      { ...US_INPUT, to: { country: 'US', zip: '90002' } },
      /TaxJar needs to\.state for a US destination/,
    ],
    [
      { ...US_INPUT, to: { country: 'CA', zip: 'V5K 0A1' } },
      /TaxJar needs to\.state for a Canadian destination .* 'ON'/,
    ],
    [
      { ...US_INPUT, to: { country: 'US', state: 'CA', zip: '9000' } },
      /to\.zip must be a 5-digit US ZIP code or ZIP\+4 .* got "9000"/,
    ],
    [
      { ...US_INPUT, from: { country: 'US', zip: '92093 1234' } },
      /from\.zip must be a 5-digit US ZIP code/,
    ],
    [
      { ...US_INPUT, to: { country: 'GB', zip: 'SW1A/1AA' } },
      /to\.zip must be a postal code of letters, digits, spaces and hyphens/,
    ],
    [
      { ...US_INPUT, customerExemptionType: 'exempt' },
      /customerExemptionType must be one of wholesale, government, marketplace, other, non_exempt for TaxJar, got "exempt"/,
    ],
    [
      { ...US_INPUT, lineItems: [{ quantity: 1.5, unitPrice: 2 }] },
      /lineItems\[0\]\.quantity must be a whole number of units for TaxJar, got 1\.5/,
    ],
  ])('rejects input TaxJar would refuse (%#)', (input, message) => {
    expect(() => toTaxJarTaxesRequest(input)).toThrow(TypeError)
    expect(() => toTaxJarTaxesRequest(input)).toThrow(message)
  })

  it('lists exactly the exemption types TaxJar documents', () => {
    expect(TAXJAR_EXEMPTION_TYPES).toEqual([
      'wholesale',
      'government',
      'marketplace',
      'other',
      'non_exempt',
    ])
    for (const type of TAXJAR_EXEMPTION_TYPES) {
      expect(
        toTaxJarTaxesRequest({ ...US_INPUT, customerExemptionType: type }).exemption_type,
      ).toBe(type)
    }
  })
})

describe('toTaxJarRateRequest', () => {
  it('normalizes the postal code, country, state and city', () => {
    expect(
      toTaxJarRateRequest({ zip: ' 90404 ', country: 'us', state: 'ca', city: ' Santa Monica ' }),
    ).toEqual({
      zip: '90404',
      country: 'US',
      state: 'CA',
      city: 'Santa Monica',
    })
    expect(toTaxJarRateRequest({ zip: 'V5K 0A1', country: 'CA', state: ' ' })).toEqual({
      zip: 'V5K 0A1',
      country: 'CA',
    })
  })

  it.each([
    [{ zip: '904', country: 'US' }, /address\.zip must be a 5-digit US ZIP code/],
    [{ zip: '../taxes', country: 'GB' }, /address\.zip must be a postal code of letters/],
    [{ country: 'US' }, /address\.zip must be a 5-digit US ZIP code .* got ""/],
  ])('rejects a malformed postal code (%#)', (address, message) => {
    expect(() => toTaxJarRateRequest(address)).toThrow(message)
  })
})

describe('parseTaxJarTax', () => {
  it('maps a nexus answer, keeping the four breakdown levels', () => {
    expect(parseTaxJarTax({ tax: NEXUS_TAX })).toEqual({
      ok: true,
      value: {
        orderTotalAmount: 16.5,
        taxableAmount: 15,
        amountToCollect: 1.35,
        rate: 0.09,
        hasNexus: true,
        freightTaxable: false,
        taxSource: 'destination',
        breakdown: {
          stateTaxCollectable: 0.98,
          countyTaxCollectable: 0.15,
          cityTaxCollectable: 0,
          specialTaxCollectable: 0.22,
        },
      },
    })
  })

  it('maps a no-nexus answer, filling the figures TaxJar leaves out with zero', () => {
    expect(
      parseTaxJarTax({
        tax: { order_total_amount: 16.5, shipping: 1.5, has_nexus: false, tax_source: null },
      }),
    ).toEqual({
      ok: true,
      value: {
        orderTotalAmount: 16.5,
        taxableAmount: 0,
        amountToCollect: 0,
        rate: 0,
        hasNexus: false,
        freightTaxable: false,
      },
    })
  })

  it('omits a breakdown with no recognized levels (an international order)', () => {
    const result = parseTaxJarTax({
      tax: { ...NEXUS_TAX, breakdown: { gst: 0.75, gst_taxable_amount: 15 } },
    })
    expect(result.ok && result.value.breakdown).toBeUndefined()
  })

  it('keeps only the breakdown levels TaxJar reported', () => {
    const result = parseTaxJarTax({
      tax: {
        ...NEXUS_TAX,
        breakdown: { state_tax_collectable: '0.98', county_tax_collectable: null },
      },
    })
    expect(result.ok && result.value.breakdown).toEqual({ stateTaxCollectable: 0.98 })
  })

  it.each([
    [{}, 'the body has no tax object'],
    [{ tax: [] }, 'the body has no tax object'],
    [{ tax: { ...NEXUS_TAX, has_nexus: 'true' } }, 'tax.has_nexus is not a boolean'],
    [
      { tax: { ...NEXUS_TAX, order_total_amount: undefined } },
      'tax.order_total_amount is missing or not a non-negative number',
    ],
    [
      { tax: { ...NEXUS_TAX, order_total_amount: -1 } },
      'tax.order_total_amount is missing or not a non-negative number',
    ],
    [
      { tax: { ...NEXUS_TAX, taxable_amount: undefined } },
      'tax.taxable_amount is missing or not a non-negative number',
    ],
    [
      { tax: { ...NEXUS_TAX, amount_to_collect: null } },
      'tax.amount_to_collect is missing or not a non-negative number',
    ],
    [
      { tax: { ...NEXUS_TAX, amount_to_collect: '' } },
      'tax.amount_to_collect is missing or not a non-negative number',
    ],
    [{ tax: { ...NEXUS_TAX, rate: 9 } }, 'tax.rate is missing or not a fraction from 0 to 1'],
    [{ tax: { ...NEXUS_TAX, freight_taxable: undefined } }, 'tax.freight_taxable is not a boolean'],
  ])('rejects a malformed answer instead of returning a zero tax (%#)', (body, problem) => {
    expect(parseTaxJarTax(body)).toEqual({ ok: false, problem })
  })
})

describe('parseTaxJarRate', () => {
  const request = { zip: '90404', country: 'US' }

  it('maps a US answer, turning decimal strings into numbers', () => {
    expect(
      parseTaxJarRate(
        {
          rate: {
            zip: '90404',
            country: 'US',
            country_rate: '0.0',
            state: 'CA',
            state_rate: '0.0625',
            county: 'LOS ANGELES',
            county_rate: '0.01',
            city: 'SANTA MONICA',
            city_rate: '0.0',
            combined_district_rate: '0.03',
            combined_rate: '0.1025',
            freight_taxable: false,
          },
        },
        request,
      ),
    ).toEqual({
      ok: true,
      value: {
        country: 'US',
        state: 'CA',
        zip: '90404',
        combinedRate: 0.1025,
        stateRate: 0.0625,
        countyRate: 0.01,
        cityRate: 0,
        freightTaxable: false,
      },
    })
  })

  it("falls back to the request's country and zip, and to standard_rate for EU countries", () => {
    expect(
      parseTaxJarRate(
        {
          rate: {
            country: 'fi',
            name: 'Finland',
            standard_rate: '0.24',
            reduced_rate: '0.0',
            freight_taxable: true,
          },
        },
        { zip: '00150', country: 'FI' },
      ),
    ).toEqual({
      ok: true,
      value: { country: 'FI', zip: '00150', combinedRate: 0.24, freightTaxable: true },
    })
    expect(parseTaxJarRate({ rate: { combined_rate: 0.05 } }, request)).toEqual({
      ok: true,
      value: { country: 'US', zip: '90404', combinedRate: 0.05 },
    })
  })

  it.each([
    [{}, 'the body has no rate object'],
    [{ rate: { zip: '90404' } }, 'rate.combined_rate is missing or not a fraction from 0 to 1'],
    [
      { rate: { combined_rate: '9.75' } },
      'rate.combined_rate is missing or not a fraction from 0 to 1',
    ],
    [
      { rate: { combined_rate: 'n/a' } },
      'rate.combined_rate is missing or not a fraction from 0 to 1',
    ],
  ])('rejects a malformed answer (%#)', (body, problem) => {
    expect(parseTaxJarRate(body, request)).toEqual({ ok: false, problem })
  })
})
