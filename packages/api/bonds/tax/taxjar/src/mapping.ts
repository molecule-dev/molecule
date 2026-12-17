/**
 * Mapping between the core tax types and TaxJar's wire format: requests
 * (with TaxJar's own input rules checked before any request) and responses
 * (with every figure the result needs checked, so a malformed answer can
 * never turn into a wrong — or zero — tax).
 *
 * @module
 */

import type {
  TaxAddress,
  TaxCalculationInput,
  TaxCalculationResult,
  TaxRateAddress,
  TaxRateResult,
} from '@molecule/api-tax'

import type {
  TaxJarExemptionType,
  TaxJarParseResult,
  TaxJarRateRequest,
  TaxJarTaxesRequest,
} from './types.js'
import { isRecord, toFiniteNumber, toNonEmptyString } from './util.js'

/** The customer exemption types TaxJar accepts. */
export const TAXJAR_EXEMPTION_TYPES: readonly TaxJarExemptionType[] = [
  'wholesale',
  'government',
  'marketplace',
  'other',
  'non_exempt',
]

/** A US ZIP code: five digits, optionally ZIP+4. */
const US_ZIP = /^\d{5}(?:-\d{4})?$/

/** Any other postal code: letters, digits, inner spaces and hyphens, up to 12 characters. */
const POSTAL_CODE = /^[A-Za-z0-9](?:[A-Za-z0-9 -]{0,10}[A-Za-z0-9])?$/

/** Each breakdown field of the core result, with the TaxJar breakdown field it is read from. */
const BREAKDOWN_FIELDS = [
  ['stateTaxCollectable', 'state_tax_collectable'],
  ['countyTaxCollectable', 'county_tax_collectable'],
  ['cityTaxCollectable', 'city_tax_collectable'],
  ['specialTaxCollectable', 'special_district_tax_collectable'],
] as const

/**
 * Whether a value is one of TaxJar's exemption types.
 * @param value - The value.
 * @returns `true` for an accepted exemption type.
 */
const isExemptionType = (value: string): value is TaxJarExemptionType =>
  TAXJAR_EXEMPTION_TYPES.some((type) => type === value)

/**
 * Checks a postal code against the format TaxJar accepts for its country.
 * @param zip - The trimmed postal code.
 * @param country - The uppercase country code.
 * @param path - The field path, for the message.
 * @throws {TypeError} When the postal code is malformed.
 */
const assertPostalCode = (zip: string, country: string, path: string): void => {
  if (country === 'US' ? !US_ZIP.test(zip) : !POSTAL_CODE.test(zip)) {
    throw new TypeError(
      country === 'US'
        ? `${path} must be a 5-digit US ZIP code or ZIP+4 (e.g. '90404' or '90404-3370'), got ${JSON.stringify(zip)}`
        : `${path} must be a postal code of letters, digits, spaces and hyphens (e.g. 'V5K 0A1'), got ${JSON.stringify(zip)}`,
    )
  }
}

/**
 * Normalizes one address the way TaxJar expects it: country and state
 * uppercased, every string trimmed, blank fields dropped, and the postal
 * code checked against its country's format.
 * @param address - The core address.
 * @param path - `'from'` or `'to'`, for error messages.
 * @returns The normalized address.
 * @throws {TypeError} When the postal code is malformed for its country.
 */
const normalizeAddress = (address: TaxAddress, path: 'from' | 'to'): TaxAddress => {
  const country = address.country.trim().toUpperCase()
  const zip = toNonEmptyString(address.zip)
  if (zip !== undefined) assertPostalCode(zip, country, `${path}.zip`)
  const state = toNonEmptyString(address.state)?.toUpperCase()
  const city = toNonEmptyString(address.city)
  const street = toNonEmptyString(address.street)
  return {
    country,
    ...(zip === undefined ? {} : { zip }),
    ...(state === undefined ? {} : { state }),
    ...(city === undefined ? {} : { city }),
    ...(street === undefined ? {} : { street }),
  }
}

/**
 * Builds the `POST /taxes` body from a core calculation input, after
 * TaxJar's own rules: a US destination needs `to.zip` and `to.state`, a
 * Canadian one `to.state` (the province), quantities are whole units, and
 * `customerExemptionType` is one of `TAXJAR_EXEMPTION_TYPES`.
 *
 * Run the core's `assertTaxCalculationInput()` on the input first (the
 * provider does).
 *
 * @param input - A checked core calculation input.
 * @returns The TaxJar request body.
 * @throws {TypeError} When the input breaks one of TaxJar's rules.
 */
export const toTaxJarTaxesRequest = (input: TaxCalculationInput): TaxJarTaxesRequest => {
  const to = normalizeAddress(input.to, 'to')
  const from = input.from === undefined ? undefined : normalizeAddress(input.from, 'from')
  if (to.country === 'US' && to.zip === undefined) {
    throw new TypeError(
      "TaxJar needs to.zip for a US destination (e.g. to: { country: 'US', state: 'CA', zip: '90002' }).",
    )
  }
  if (to.country === 'US' && to.state === undefined) {
    throw new TypeError(
      "TaxJar needs to.state for a US destination (the two-letter state code, e.g. 'CA').",
    )
  }
  if (to.country === 'CA' && to.state === undefined) {
    throw new TypeError(
      "TaxJar needs to.state for a Canadian destination (the two-letter province code, e.g. 'ON').",
    )
  }

  let exemptionType: TaxJarExemptionType | undefined
  const exemption = toNonEmptyString(input.customerExemptionType)
  if (exemption !== undefined) {
    if (!isExemptionType(exemption)) {
      throw new TypeError(
        `customerExemptionType must be one of ${TAXJAR_EXEMPTION_TYPES.join(', ')} for TaxJar, got ${JSON.stringify(exemption)}`,
      )
    }
    exemptionType = exemption
  }

  const lineItems = input.lineItems?.map((item, index) => {
    if (!Number.isInteger(item.quantity)) {
      throw new TypeError(
        `lineItems[${index}].quantity must be a whole number of units for TaxJar, got ${item.quantity}`,
      )
    }
    const id = toNonEmptyString(item.id)
    const productTaxCode = toNonEmptyString(item.productTaxCode)
    return {
      ...(id === undefined ? {} : { id }),
      quantity: item.quantity,
      unit_price: item.unitPrice,
      ...(item.discount === undefined ? {} : { discount: item.discount }),
      ...(productTaxCode === undefined ? {} : { product_tax_code: productTaxCode }),
    }
  })

  return {
    ...(from === undefined
      ? {}
      : {
          from_country: from.country,
          ...(from.zip === undefined ? {} : { from_zip: from.zip }),
          ...(from.state === undefined ? {} : { from_state: from.state }),
          ...(from.city === undefined ? {} : { from_city: from.city }),
          ...(from.street === undefined ? {} : { from_street: from.street }),
        }),
    to_country: to.country,
    ...(to.zip === undefined ? {} : { to_zip: to.zip }),
    ...(to.state === undefined ? {} : { to_state: to.state }),
    ...(to.city === undefined ? {} : { to_city: to.city }),
    ...(to.street === undefined ? {} : { to_street: to.street }),
    ...(input.amount === undefined ? {} : { amount: input.amount }),
    shipping: input.shipping,
    ...(exemptionType === undefined ? {} : { exemption_type: exemptionType }),
    ...(lineItems === undefined || lineItems.length === 0 ? {} : { line_items: lineItems }),
  }
}

/**
 * Builds a `GET /rates/{zip}` request from a core rate address: the postal
 * code checked against its country's format (5-digit ZIP or ZIP+4 in the
 * US), country and state uppercased, strings trimmed.
 *
 * Run the core's `assertTaxRateAddress()` on the address first (the
 * provider does).
 *
 * @param address - A checked core rate address.
 * @returns The postal code and query parameters.
 * @throws {TypeError} When the postal code is malformed for its country.
 */
export const toTaxJarRateRequest = (address: TaxRateAddress): TaxJarRateRequest => {
  const country = address.country.trim().toUpperCase()
  const zip = (address.zip ?? '').trim()
  assertPostalCode(zip, country, 'address.zip')
  const state = toNonEmptyString(address.state)
  const city = toNonEmptyString(address.city)
  return {
    zip,
    country,
    ...(state === undefined ? {} : { state: state.toUpperCase() }),
    ...(city === undefined ? {} : { city }),
  }
}

/**
 * Reads a rate, which must be a decimal fraction between 0 and 1.
 * @param value - The field value.
 * @returns The rate, or `undefined` when absent, non-numeric or out of range.
 */
const toRate = (value: unknown): number | undefined => {
  const rate = toFiniteNumber(value)
  return rate !== undefined && rate >= 0 && rate <= 1 ? rate : undefined
}

/**
 * Reads a money amount, which must not be negative.
 * @param value - The field value.
 * @returns The amount, or `undefined` when absent, non-numeric or negative.
 */
const toAmount = (value: unknown): number | undefined => {
  const amount = toFiniteNumber(value)
  return amount !== undefined && amount >= 0 ? amount : undefined
}

/**
 * Maps a `POST /taxes` response body to the core result.
 *
 * `order_total_amount` and `has_nexus` are always required. With nexus,
 * `taxable_amount`, `amount_to_collect`, `rate` (a fraction from 0 to 1) and
 * `freight_taxable` are required too — a missing one is a malformed answer,
 * never a zero tax. Without nexus nothing is owed, so any of those TaxJar
 * leaves out is `0` / `false`. The breakdown keeps the state, county, city
 * and special-district amounts TaxJar reports.
 *
 * @param body - The parsed response body (`{ tax: { … } }`).
 * @returns The result, or what was wrong with the body.
 */
export const parseTaxJarTax = (
  body: Record<string, unknown>,
): TaxJarParseResult<TaxCalculationResult> => {
  const { tax } = body
  if (!isRecord(tax)) return { ok: false, problem: 'the body has no tax object' }

  const hasNexus = tax.has_nexus
  if (typeof hasNexus !== 'boolean') return { ok: false, problem: 'tax.has_nexus is not a boolean' }
  const orderTotalAmount = toAmount(tax.order_total_amount)
  if (orderTotalAmount === undefined) {
    return { ok: false, problem: 'tax.order_total_amount is missing or not a non-negative number' }
  }

  const fallback = hasNexus ? undefined : 0
  const taxableAmount = toAmount(tax.taxable_amount) ?? fallback
  if (taxableAmount === undefined) {
    return { ok: false, problem: 'tax.taxable_amount is missing or not a non-negative number' }
  }
  const amountToCollect = toAmount(tax.amount_to_collect) ?? fallback
  if (amountToCollect === undefined) {
    return { ok: false, problem: 'tax.amount_to_collect is missing or not a non-negative number' }
  }
  const rate = toRate(tax.rate) ?? fallback
  if (rate === undefined) {
    return { ok: false, problem: 'tax.rate is missing or not a fraction from 0 to 1' }
  }
  const freightTaxable =
    typeof tax.freight_taxable === 'boolean' ? tax.freight_taxable : hasNexus ? undefined : false
  if (freightTaxable === undefined) {
    return { ok: false, problem: 'tax.freight_taxable is not a boolean' }
  }

  const result: TaxCalculationResult = {
    orderTotalAmount,
    taxableAmount,
    amountToCollect,
    rate,
    hasNexus,
    freightTaxable,
  }
  const taxSource = toNonEmptyString(tax.tax_source)
  if (taxSource !== undefined) result.taxSource = taxSource

  if (isRecord(tax.breakdown)) {
    const wire = tax.breakdown
    const breakdown: NonNullable<TaxCalculationResult['breakdown']> = {}
    for (const [key, field] of BREAKDOWN_FIELDS) {
      const amount = toAmount(wire[field])
      if (amount !== undefined) breakdown[key] = amount
    }
    if (Object.keys(breakdown).length > 0) result.breakdown = breakdown
  }
  return { ok: true, value: result }
}

/**
 * Maps a `GET /rates/{zip}` response body to the core result.
 *
 * `combined_rate` (or, for EU countries, `standard_rate`) is required and
 * must be a fraction from 0 to 1; TaxJar sends rates as decimal strings
 * (`'0.0975'`), which become numbers. `country` and `zip` fall back to the
 * request's when TaxJar leaves them out; every other field is present only
 * when TaxJar reported it.
 *
 * @param body - The parsed response body (`{ rate: { … } }`).
 * @param request - The request the body answers.
 * @returns The result, or what was wrong with the body.
 */
export const parseTaxJarRate = (
  body: Record<string, unknown>,
  request: TaxJarRateRequest,
): TaxJarParseResult<TaxRateResult> => {
  const { rate } = body
  if (!isRecord(rate)) return { ok: false, problem: 'the body has no rate object' }

  const combinedRate = toRate(rate.combined_rate) ?? toRate(rate.standard_rate)
  if (combinedRate === undefined) {
    return { ok: false, problem: 'rate.combined_rate is missing or not a fraction from 0 to 1' }
  }

  const result: TaxRateResult = {
    country: toNonEmptyString(rate.country)?.toUpperCase() ?? request.country,
    zip: toNonEmptyString(rate.zip) ?? request.zip,
    combinedRate,
  }
  const state = toNonEmptyString(rate.state)
  if (state !== undefined) result.state = state
  const stateRate = toRate(rate.state_rate)
  if (stateRate !== undefined) result.stateRate = stateRate
  const countyRate = toRate(rate.county_rate)
  if (countyRate !== undefined) result.countyRate = countyRate
  const cityRate = toRate(rate.city_rate)
  if (cityRate !== undefined) result.cityRate = cityRate
  if (typeof rate.freight_taxable === 'boolean') result.freightTaxable = rate.freight_taxable
  return { ok: true, value: result }
}
