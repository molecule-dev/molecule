/**
 * Tests for the shared tax input checks.
 *
 * @module
 */

import { describe, expect, it } from 'vitest'

import { assertTaxCalculationInput, assertTaxRateAddress } from '../validation.js'

/** A valid input every case starts from. */
const VALID = {
  from: { country: 'US', state: 'CA', zip: '92093', city: 'La Jolla', street: '9500 Gilman Dr' },
  to: { country: 'US', state: 'CA', zip: '90002', city: 'Los Angeles', street: '1335 E 103rd St' },
  shipping: 1.5,
  amount: 15,
  lineItems: [{ id: '1', quantity: 1, unitPrice: 15, discount: 0, productTaxCode: '20010' }],
  customerExemptionType: 'non_exempt',
}

describe('assertTaxCalculationInput', () => {
  it('accepts a complete valid input', () => {
    expect(() => assertTaxCalculationInput(VALID)).not.toThrow()
  })

  it('accepts line items without amount, and amount without line items', () => {
    expect(() =>
      assertTaxCalculationInput({
        to: { country: 'US' },
        shipping: 0,
        lineItems: [{ quantity: 2, unitPrice: 9.99 }],
      }),
    ).not.toThrow()
    expect(() =>
      assertTaxCalculationInput({ to: { country: 'us' }, shipping: 0, amount: 10 }),
    ).not.toThrow()
  })

  it('accepts optional fields that are present but undefined', () => {
    expect(() =>
      assertTaxCalculationInput({
        to: { country: 'US', state: undefined },
        shipping: 0,
        amount: 10,
        from: undefined,
        lineItems: undefined,
      }),
    ).not.toThrow()
  })

  it('accepts a discount equal to the line total despite float rounding', () => {
    expect(() =>
      assertTaxCalculationInput({
        to: { country: 'US' },
        shipping: 0,
        lineItems: [{ quantity: 3, unitPrice: 19.99, discount: 59.97 }],
      }),
    ).not.toThrow()
  })

  it.each([null, undefined, 'order', 42, []])('rejects a non-object input (%j)', (input) => {
    expect(() => assertTaxCalculationInput(input)).toThrow(TypeError)
    expect(() => assertTaxCalculationInput(input)).toThrow(/calculateTax\(\) takes an object/)
  })

  it('rejects an unknown top-level field, naming the real fields', () => {
    expect(() => assertTaxCalculationInput({ ...VALID, amountCents: 1500 })).toThrow(
      /unknown field 'amountCents' — TaxCalculationInput fields are from, to, amount, shipping/,
    )
  })

  it.each([
    [{ ...VALID, to: undefined }, /to must be an address object/],
    [{ ...VALID, to: 'US' }, /to must be an address object/],
    [{ ...VALID, to: { state: 'CA' } }, /to\.country must be a two-letter ISO 3166-1 alpha-2 code/],
    [{ ...VALID, to: { country: 'USA' } }, /to\.country .* got "USA"/],
    [{ ...VALID, from: { country: '' } }, /from\.country must be a two-letter/],
    [
      { ...VALID, to: { country: 'US', zip: 90002 } },
      /to\.zip must be a string when given, got 90002/,
    ],
    [
      { ...VALID, from: { country: 'US', street: ['a'] } },
      /from\.street must be a string when given, got an array/,
    ],
  ])('rejects a malformed address (%#)', (input, message) => {
    expect(() => assertTaxCalculationInput(input)).toThrow(TypeError)
    expect(() => assertTaxCalculationInput(input)).toThrow(message)
  })

  it('rejects a misnamed address field instead of ignoring it', () => {
    expect(() =>
      assertTaxCalculationInput({ ...VALID, to: { country: 'US', postalCode: '90002' } }),
    ).toThrow(
      /to has unknown field 'postalCode' — TaxAddress fields are country, state, zip, city, street/,
    )
  })

  it.each([
    [
      { ...VALID, shipping: undefined },
      TypeError,
      /shipping must be a finite number in the major currency unit/,
    ],
    [{ ...VALID, shipping: '1.50' }, TypeError, /shipping must be a finite number/],
    [
      { ...VALID, shipping: Number.POSITIVE_INFINITY },
      TypeError,
      /shipping must be a finite number/,
    ],
    [{ ...VALID, shipping: -1 }, RangeError, /shipping must not be negative, got -1/],
    [{ ...VALID, amount: Number.NaN }, TypeError, /amount must be a finite number/],
    [{ ...VALID, amount: -0.01 }, RangeError, /amount must not be negative/],
  ])('rejects a bad money amount (%#)', (input, errorType, message) => {
    expect(() => assertTaxCalculationInput(input)).toThrow(errorType)
    expect(() => assertTaxCalculationInput(input)).toThrow(message)
  })

  it('requires lineItems or amount', () => {
    for (const input of [
      { to: { country: 'US' }, shipping: 0 },
      { to: { country: 'US' }, shipping: 0, lineItems: [] },
    ]) {
      expect(() => assertTaxCalculationInput(input)).toThrow(
        /needs lineItems \(preferred: tax codes and discounts apply per line\) or amount/,
      )
    }
  })

  it('rejects lineItems that are not an array', () => {
    expect(() => assertTaxCalculationInput({ ...VALID, lineItems: { quantity: 1 } })).toThrow(
      /lineItems must be an array of line items, got object/,
    )
  })

  it.each([
    [[null], TypeError, /lineItems\[0\] must be a line item object/],
    [[{ unitPrice: 1 }], TypeError, /lineItems\[0\]\.quantity must be a finite number/],
    [
      [{ quantity: 0, unitPrice: 1 }],
      RangeError,
      /lineItems\[0\]\.quantity must be positive, got 0/,
    ],
    [
      [{ quantity: 1, unitPrice: 1 }, { quantity: 1 }],
      TypeError,
      /lineItems\[1\]\.unitPrice must be a finite number/,
    ],
    [
      [{ quantity: 1, unitPrice: -2 }],
      RangeError,
      /lineItems\[0\]\.unitPrice must not be negative/,
    ],
    [
      [{ quantity: 1, unitPrice: 1, discount: '0' }],
      TypeError,
      /lineItems\[0\]\.discount must be a finite number/,
    ],
    [
      [{ quantity: 1, unitPrice: 1, id: 7 }],
      TypeError,
      /lineItems\[0\]\.id must be a string when given/,
    ],
    [
      [{ quantity: 1, unitPrice: 1, productTaxCode: 31000 }],
      TypeError,
      /lineItems\[0\]\.productTaxCode must be a string/,
    ],
    [
      [{ quantity: 1, price: 1 }],
      TypeError,
      /lineItems\[0\] has unknown field 'price' — TaxLineItem fields are id, quantity, unitPrice/,
    ],
  ])('rejects a malformed line item (%#)', (lineItems, errorType, message) => {
    const input = { ...VALID, lineItems }
    expect(() => assertTaxCalculationInput(input)).toThrow(errorType)
    expect(() => assertTaxCalculationInput(input)).toThrow(message)
  })

  it('rejects a discount larger than its line (a percentage passed as an amount)', () => {
    expect(() =>
      assertTaxCalculationInput({
        ...VALID,
        lineItems: [{ quantity: 2, unitPrice: 4, discount: 10 }],
      }),
    ).toThrow(/lineItems\[0\]\.discount \(10\) exceeds the line total quantity × unitPrice \(8\)/)
  })

  it('rejects a non-string customerExemptionType', () => {
    expect(() => assertTaxCalculationInput({ ...VALID, customerExemptionType: true })).toThrow(
      /customerExemptionType must be a string when given, got true/,
    )
  })

  it('shortens a long rejected string in the message', () => {
    const country = 'X'.repeat(100)
    expect(() => assertTaxCalculationInput({ ...VALID, to: { country } })).toThrow(
      new RegExp(`got "${'X'.repeat(40)}…"`),
    )
  })
})

describe('assertTaxRateAddress', () => {
  it('accepts a zip with a country, state and city', () => {
    expect(() =>
      assertTaxRateAddress({ zip: '90404', country: 'US', state: 'CA', city: 'Santa Monica' }),
    ).not.toThrow()
    expect(() => assertTaxRateAddress({ zip: 'V5K 0A1', country: 'ca' })).not.toThrow()
  })

  it.each([
    [null, /getTaxRate\(\) takes an address object/],
    [{ zip: '90404' }, /address\.country must be a two-letter/],
    [
      { country: 'US' },
      /address\.zip must be a non-empty postal code such as '90404', got undefined/,
    ],
    [{ country: 'US', zip: '  ' }, /address\.zip must be a non-empty postal code/],
    [{ country: 'US', zip: 90404 }, /address\.zip must be a non-empty postal code .* got 90404/],
    [{ country: 'US', zip: '90404', state: 6 }, /address\.state must be a string when given/],
    [{ country: 'US', zip: '90404', city: false }, /address\.city must be a string when given/],
    [
      { country: 'US', zip: '90404', street: '1 Main St' },
      /unknown field 'street' — TaxRateAddress fields are country, state, zip, city/,
    ],
  ])('rejects a malformed address (%#)', (address, message) => {
    expect(() => assertTaxRateAddress(address)).toThrow(TypeError)
    expect(() => assertTaxRateAddress(address)).toThrow(message)
  })
})
