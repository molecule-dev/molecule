/**
 * Input checks shared by every tax bond.
 *
 * The core's `calculateTax()` / `getTaxRate()` run them before the provider,
 * and bonds run them again in their own `calculateTax()` / `getRate()`, so a
 * malformed order fails locally with the exact field and fix — before any
 * vendor request, and before a wrong amount can turn into a wrong tax.
 *
 * @module
 */

import type { TaxCalculationInput, TaxRateAddress } from './types.js'

/** The fields a `TaxAddress` may have. */
const ADDRESS_FIELDS = ['country', 'state', 'zip', 'city', 'street'] as const

/** The fields a `TaxRateAddress` may have. */
const RATE_ADDRESS_FIELDS = ['country', 'state', 'zip', 'city'] as const

/** The fields a `TaxLineItem` may have. */
const LINE_ITEM_FIELDS = ['id', 'quantity', 'unitPrice', 'discount', 'productTaxCode'] as const

/** The fields a `TaxCalculationInput` may have. */
const INPUT_FIELDS = [
  'from',
  'to',
  'amount',
  'shipping',
  'lineItems',
  'customerExemptionType',
] as const

/** A two-letter ISO 3166-1 alpha-2 country code, in either case. */
const COUNTRY_CODE = /^[A-Za-z]{2}$/

/**
 * Whether a value is a non-null, non-array object.
 * @param value - The value.
 * @returns `true` for a plain object.
 */
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * Describes a rejected value for an error message without dumping large input.
 * @param value - The value.
 * @returns A short description.
 */
const show = (value: unknown): string => {
  if (typeof value === 'string')
    return JSON.stringify(value.length > 40 ? `${value.slice(0, 40)}…` : value)
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'an array'
  return typeof value
}

/**
 * Rejects fields the type does not define, so a misnamed field (`postalCode`
 * for `zip`, `price` for `unitPrice`) fails loudly instead of being ignored.
 * @param value - The object.
 * @param allowed - Its known fields.
 * @param path - Where it sits in the input, for the message.
 * @param typeName - The type name, for the message.
 * @throws {TypeError} When the object has a field the type does not define.
 */
const assertKnownFields = (
  value: Record<string, unknown>,
  allowed: readonly string[],
  path: string,
  typeName: string,
): void => {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      throw new TypeError(
        `${path} has unknown field '${key}' — ${typeName} fields are ${allowed.join(', ')}. ` +
          'Map your own field names onto these.',
      )
    }
  }
}

/**
 * Checks that an optional field is a string when present.
 * @param value - The field value.
 * @param path - The field path, for the message.
 * @throws {TypeError} When the value is present and not a string.
 */
const assertOptionalString = (value: unknown, path: string): void => {
  if (value !== undefined && typeof value !== 'string') {
    throw new TypeError(`${path} must be a string when given, got ${show(value)}`)
  }
}

/**
 * Checks that a value is a non-negative money amount.
 * @param value - The field value.
 * @param path - The field path, for the message.
 * @throws {TypeError} When the value is not a finite number.
 * @throws {RangeError} When the value is negative.
 */
function assertAmount(value: unknown, path: string): asserts value is number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TypeError(
      `${path} must be a finite number in the major currency unit (19.99, not 1999 cents), got ${show(value)}`,
    )
  }
  if (value < 0) throw new RangeError(`${path} must not be negative, got ${value}`)
}

/**
 * Checks the country of an address.
 * @param value - The country field.
 * @param path - The address path, for the message.
 * @throws {TypeError} When it is not a two-letter country code.
 */
const assertCountry = (value: unknown, path: string): void => {
  if (typeof value !== 'string' || !COUNTRY_CODE.test(value.trim())) {
    throw new TypeError(
      `${path}.country must be a two-letter ISO 3166-1 alpha-2 code such as 'US', got ${show(value)}`,
    )
  }
}

/**
 * Checks one address of a calculation input.
 * @param value - The address.
 * @param path - `'from'` or `'to'`.
 * @throws {TypeError} When it is not a valid `TaxAddress`.
 */
const assertAddress = (value: unknown, path: string): void => {
  if (!isRecord(value)) {
    throw new TypeError(
      `${path} must be an address object { country, state?, zip?, city?, street? }, got ${show(value)}`,
    )
  }
  assertKnownFields(value, ADDRESS_FIELDS, path, 'TaxAddress')
  assertCountry(value.country, path)
  for (const field of ['state', 'zip', 'city', 'street'] as const) {
    assertOptionalString(value[field], `${path}.${field}`)
  }
}

/**
 * Checks one order line.
 * @param value - The line.
 * @param path - Its path, e.g. `'lineItems[2]'`.
 * @throws {TypeError} When it is not a valid `TaxLineItem`.
 * @throws {RangeError} When a number is out of range.
 */
const assertLineItem = (value: unknown, path: string): void => {
  if (!isRecord(value)) {
    throw new TypeError(
      `${path} must be a line item object { quantity, unitPrice, discount?, id?, productTaxCode? }, got ${show(value)}`,
    )
  }
  assertKnownFields(value, LINE_ITEM_FIELDS, path, 'TaxLineItem')
  const { quantity, unitPrice, discount } = value
  if (typeof quantity !== 'number' || !Number.isFinite(quantity)) {
    throw new TypeError(`${path}.quantity must be a finite number, got ${show(quantity)}`)
  }
  if (quantity <= 0) throw new RangeError(`${path}.quantity must be positive, got ${quantity}`)
  assertAmount(unitPrice, `${path}.unitPrice`)
  if (discount !== undefined) {
    assertAmount(discount, `${path}.discount`)
    const lineTotal = quantity * unitPrice
    if (discount > lineTotal * (1 + 1e-9) + 1e-9) {
      throw new RangeError(
        `${path}.discount (${discount}) exceeds the line total quantity × unitPrice ` +
          `(${lineTotal}); discount is the whole line's discount in currency units, not a percentage.`,
      )
    }
  }
  assertOptionalString(value.id, `${path}.id`)
  assertOptionalString(value.productTaxCode, `${path}.productTaxCode`)
}

/**
 * Checks a tax calculation input before it reaches a provider: known fields
 * only, a two-letter `country` on each address, non-negative finite amounts
 * (`shipping` required), positive quantities, line discounts no larger than
 * the line, and `amount` or at least one line item.
 *
 * Country codes are accepted in either case; bonds send them uppercase.
 *
 * @param input - The calculation input.
 * @throws {TypeError} When a field is missing, misnamed or of the wrong type.
 * @throws {RangeError} When a number is out of range.
 */
export function assertTaxCalculationInput(input: unknown): asserts input is TaxCalculationInput {
  if (!isRecord(input)) {
    throw new TypeError(
      `calculateTax() takes an object { to, shipping, lineItems? | amount?, from?, customerExemptionType? }, got ${show(input)}`,
    )
  }
  assertKnownFields(input, INPUT_FIELDS, 'the tax calculation input', 'TaxCalculationInput')
  assertAddress(input.to, 'to')
  if (input.from !== undefined) assertAddress(input.from, 'from')
  assertAmount(input.shipping, 'shipping')
  if (input.amount !== undefined) assertAmount(input.amount, 'amount')

  const { lineItems } = input
  if (lineItems !== undefined) {
    if (!Array.isArray(lineItems)) {
      throw new TypeError(`lineItems must be an array of line items, got ${show(lineItems)}`)
    }
    lineItems.forEach((item: unknown, index) => assertLineItem(item, `lineItems[${index}]`))
  }
  if (input.amount === undefined && (lineItems === undefined || lineItems.length === 0)) {
    throw new TypeError(
      'calculateTax() needs lineItems (preferred: tax codes and discounts apply per line) or ' +
        'amount (the order total excluding shipping).',
    )
  }
  assertOptionalString(input.customerExemptionType, 'customerExemptionType')
}

/**
 * Checks a tax rate lookup address: known fields only, a two-letter
 * `country`, a non-empty `zip`, and string `state` / `city` when given.
 *
 * @param address - The lookup address.
 * @throws {TypeError} When a field is missing, misnamed or of the wrong type.
 */
export function assertTaxRateAddress(address: unknown): asserts address is TaxRateAddress {
  if (!isRecord(address)) {
    throw new TypeError(
      `getTaxRate() takes an address object { zip, country, state?, city? }, got ${show(address)}`,
    )
  }
  assertKnownFields(address, RATE_ADDRESS_FIELDS, 'the rate address', 'TaxRateAddress')
  assertCountry(address.country, 'address')
  if (typeof address.zip !== 'string' || address.zip.trim() === '') {
    throw new TypeError(
      `address.zip must be a non-empty postal code such as '90404', got ${show(address.zip)}`,
    )
  }
  assertOptionalString(address.state, 'address.state')
  assertOptionalString(address.city, 'address.city')
}
