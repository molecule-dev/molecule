/**
 * Mapping between the core tax types and AvaTax's wire format: requests
 * (with AvaTax's own input rules checked before any request) and responses
 * (with every figure the result needs checked, so a malformed answer can
 * never turn into a wrong — or zero — tax).
 *
 * @module
 */

import type {
  TaxAddress,
  TaxCalculationInput,
  TaxCalculationResult,
  TaxLineItem,
  TaxRateAddress,
  TaxRateResult,
} from '@molecule/api-tax'

import type {
  AvalaraAddress,
  AvalaraLineItem,
  AvalaraParseResult,
  AvalaraRateRequest,
  AvalaraTransactionRequest,
  AvalaraTransactionSettings,
} from './types.js'
import {
  checkAvalaraCode,
  isRecord,
  roundDecimal,
  toFiniteNumber,
  toNonEmptyString,
} from './util.js'

/**
 * The default AvaTax tax code of the shipping line: `FR020100`, shipping
 * only by common carrier, FOB destination (the code AvaTax's developer guide
 * uses for shipping charges).
 */
export const AVALARA_DEFAULT_SHIPPING_TAX_CODE = 'FR020100'

/** The default `customerCode` sent with every calculation. */
export const AVALARA_DEFAULT_CUSTOMER_CODE = 'molecule-guest'

/**
 * The line number of the shipping line. Order lines are numbered `'1'`,
 * `'2'`, … by position, so it never collides with one.
 */
export const AVALARA_SHIPPING_LINE_NUMBER = 'shipping'

/** Longest `customerCode` AvaTax accepts. */
export const AVALARA_MAX_CUSTOMER_CODE_LENGTH = 50

/** Longest tax code (`taxCode`) AvaTax accepts. */
export const AVALARA_MAX_TAX_CODE_LENGTH = 25

/** Longest entity use code AvaTax accepts. */
const MAX_ENTITY_USE_CODE_LENGTH = 25

/** Longest street line (`line1`) and city AvaTax accepts. */
const MAX_ADDRESS_FIELD_LENGTH = 50

/** Longest line reference (`ref1`) AvaTax accepts. */
const MAX_REF1_LENGTH = 250

/** Decimal places kept on money amounts (rounds float noise only). */
const MONEY_DECIMALS = 6

/** Decimal places kept on rates (rounds float noise only). */
const RATE_DECIMALS = 8

/** A US ZIP code: five digits, optionally ZIP+4. */
const US_ZIP = /^\d{5}(?:-\d{4})?$/

/** Any other postal code: letters, digits, inner spaces and hyphens, up to AvaTax's 11 characters. */
const POSTAL_CODE = /^[A-Za-z0-9](?:[A-Za-z0-9 -]{0,9}[A-Za-z0-9])?$/

/** A transaction date as AvaTax stores it. */
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/

/**
 * TaxJar's exemption types, which AvaTax does not accept as entity use codes,
 * with what to send to AvaTax instead.
 */
const TAXJAR_EXEMPTION_TYPES: Readonly<Record<string, string>> = {
  wholesale: "'G' (resale)",
  government: "'A' (federal government), 'B' (state government) or 'N' (local government)",
  marketplace: 'nothing: AvaTax has no marketplace entity use code, so omit customerExemptionType',
  other: "'L' (other)",
  non_exempt: 'nothing: omit customerExemptionType for a customer with no exemption',
}

/** The breakdown field each AvaTax jurisdiction type adds to. */
type BreakdownKey = keyof NonNullable<TaxCalculationResult['breakdown']>

/** Each AvaTax `jurisdictionType` (and its deprecated `jurisType` code) with its breakdown field. */
const JURISDICTION_BREAKDOWN: Readonly<Record<string, BreakdownKey>> = {
  State: 'stateTaxCollectable',
  STA: 'stateTaxCollectable',
  County: 'countyTaxCollectable',
  CTY: 'countyTaxCollectable',
  City: 'cityTaxCollectable',
  CIT: 'cityTaxCollectable',
  Special: 'specialTaxCollectable',
  STJ: 'specialTaxCollectable',
}

/** Each `TaxRateResult` field with the AvaTax rate `type` summed into it. */
const RATE_FIELDS = [
  ['stateRate', 'State'],
  ['countyRate', 'County'],
  ['cityRate', 'City'],
] as const

/**
 * Checks that an optional string fits AvaTax's length limit.
 * @param value - The trimmed value, or `undefined`.
 * @param maxLength - AvaTax's limit.
 * @param path - The field path, for the message.
 * @throws {RangeError} When the value is longer than AvaTax allows.
 */
const assertMaxLength = (value: string | undefined, maxLength: number, path: string): void => {
  if (value !== undefined && value.length > maxLength) {
    throw new RangeError(
      `${path} must be at most ${maxLength} characters for AvaTax, got ${value.length}`,
    )
  }
}

/**
 * Checks a postal code against the format AvaTax accepts for its country.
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
        : `${path} must be a postal code of up to 11 letters, digits, spaces and hyphens (e.g. 'V5K 0A1'), got ${JSON.stringify(zip)}`,
    )
  }
}

/**
 * Maps one core address to AvaTax's fields: country and state uppercased,
 * strings trimmed, blank fields dropped, the postal code checked against its
 * country's format and every field against AvaTax's length limits.
 * @param address - The core address.
 * @param path - `'from'` or `'to'`, for error messages.
 * @returns The AvaTax address.
 * @throws {TypeError} When the postal code is malformed for its country.
 * @throws {RangeError} When the street or city is longer than AvaTax allows.
 */
const toAvalaraAddress = (address: TaxAddress, path: 'from' | 'to'): AvalaraAddress => {
  const country = address.country.trim().toUpperCase()
  const postalCode = toNonEmptyString(address.zip)
  if (postalCode !== undefined) assertPostalCode(postalCode, country, `${path}.zip`)
  const region = toNonEmptyString(address.state)?.toUpperCase()
  const city = toNonEmptyString(address.city)
  assertMaxLength(city, MAX_ADDRESS_FIELD_LENGTH, `${path}.city`)
  const line1 = toNonEmptyString(address.street)
  assertMaxLength(line1, MAX_ADDRESS_FIELD_LENGTH, `${path}.street`)
  return {
    ...(line1 === undefined ? {} : { line1 }),
    ...(city === undefined ? {} : { city }),
    ...(region === undefined ? {} : { region }),
    country,
    ...(postalCode === undefined ? {} : { postalCode }),
  }
}

/**
 * Maps one core order line to an AvaTax line: `amount` is the net value of
 * the whole line (quantity × unit price − discount), as AvaTax defines it.
 * @param item - The core line.
 * @param index - Its position, for the line number and error messages.
 * @returns The AvaTax line.
 * @throws {RangeError} When the tax code or id is longer than AvaTax allows.
 */
const toAvalaraLine = (item: TaxLineItem, index: number): AvalaraLineItem => {
  const taxCode = toNonEmptyString(item.productTaxCode)
  assertMaxLength(taxCode, AVALARA_MAX_TAX_CODE_LENGTH, `lineItems[${index}].productTaxCode`)
  const ref1 = toNonEmptyString(item.id)
  assertMaxLength(ref1, MAX_REF1_LENGTH, `lineItems[${index}].id`)
  // The core lets a discount exceed the line total by float noise; never send a negative amount.
  const amount = Math.max(
    0,
    roundDecimal(item.quantity * item.unitPrice - (item.discount ?? 0), MONEY_DECIMALS),
  )
  return {
    number: String(index + 1),
    quantity: item.quantity,
    amount,
    ...(taxCode === undefined ? {} : { taxCode }),
    ...(ref1 === undefined ? {} : { ref1 }),
  }
}

/**
 * Checks that an `amount` given beside `lineItems` agrees with them: AvaTax
 * taxes the lines, so a disagreeing `amount` (cents beside dollars, a stale
 * total) would otherwise be silently dropped.
 * @param amount - The input's `amount`.
 * @param items - The input's line items.
 * @param lines - The mapped AvaTax lines.
 * @throws {RangeError} When `amount` matches neither the lines' total after line discounts nor before.
 */
const assertAmountMatchesLines = (
  amount: number,
  items: readonly TaxLineItem[],
  lines: readonly AvalaraLineItem[],
): void => {
  const net = roundDecimal(
    lines.reduce((sum, line) => sum + line.amount, 0),
    MONEY_DECIMALS,
  )
  const gross = roundDecimal(
    items.reduce((sum, item) => sum + item.quantity * item.unitPrice, 0),
    MONEY_DECIMALS,
  )
  // Half a minor unit per line: callers that round each line to cents still match.
  const tolerance = 0.005 * (lines.length + 1)
  if (Math.abs(amount - net) > tolerance && Math.abs(amount - gross) > tolerance) {
    throw new RangeError(
      `amount (${amount}) matches neither the lineItems total after line discounts (${net}) ` +
        `nor before them (${gross}). AvaTax taxes the lines, so drop amount or fix it — ` +
        'amounts are in the major currency unit (19.99, not 1999 cents).',
    )
  }
}

/**
 * Reads the customer's exemption type as an AvaTax entity use code.
 * @param value - The input's `customerExemptionType`.
 * @returns The entity use code, or `undefined` when none was given.
 * @throws {TypeError} When the value is one of TaxJar's exemption types.
 * @throws {RangeError} When the value is longer than AvaTax allows.
 */
const toEntityUseCode = (value: string | undefined): string | undefined => {
  const code = toNonEmptyString(value)
  if (code === undefined) return undefined
  if (Object.hasOwn(TAXJAR_EXEMPTION_TYPES, code)) {
    throw new TypeError(
      `customerExemptionType ${JSON.stringify(code)} is a TaxJar exemption type; AvaTax takes an ` +
        `entity use code instead — send ${TAXJAR_EXEMPTION_TYPES[code]}. AvaTax's ListEntityUseCodes ` +
        'API lists the codes your account accepts.',
    )
  }
  assertMaxLength(code, MAX_ENTITY_USE_CODE_LENGTH, 'customerExemptionType')
  return code
}

/**
 * Builds the `POST /transactions/create` body from a core calculation input
 * after AvaTax's own rules: a US destination needs `to.zip` (5-digit ZIP or
 * ZIP+4) and `to.state`, a Canadian one `to.state` (the province), fields fit
 * AvaTax's length limits, `customerExemptionType` is an AvaTax entity use
 * code (not a TaxJar exemption type), and an `amount` given beside
 * `lineItems` agrees with them.
 *
 * The transaction is a `SalesOrder` with `commit: false` — AvaTax calculates
 * it without recording it. Order lines are numbered `'1'`, `'2'`, … with each
 * line's `id` sent as `ref1` and its discount subtracted from its `amount`;
 * `amount` alone becomes one line. Shipping above `0` is one more line,
 * numbered `AVALARA_SHIPPING_LINE_NUMBER`, under the shipping tax code.
 *
 * Run the core's `assertTaxCalculationInput()` on the input first (the
 * provider does).
 *
 * @param input - A checked core calculation input.
 * @param settings - The transaction date, customer code and shipping tax code.
 * @returns The AvaTax request body.
 * @throws {TypeError} When the input breaks one of AvaTax's rules, or `settings.date` is not `YYYY-MM-DD`.
 * @throws {RangeError} When a field is longer than AvaTax allows, or `amount` disagrees with `lineItems`.
 */
export const toAvalaraTransactionRequest = (
  input: TaxCalculationInput,
  settings: AvalaraTransactionSettings,
): AvalaraTransactionRequest => {
  if (!ISO_DATE.test(settings.date)) {
    throw new TypeError(`date must be YYYY-MM-DD, got ${JSON.stringify(settings.date)}`)
  }
  const customerCode = checkAvalaraCode(
    settings.customerCode ?? AVALARA_DEFAULT_CUSTOMER_CODE,
    AVALARA_MAX_CUSTOMER_CODE_LENGTH,
    'customerCode',
  )
  const shippingTaxCode = checkAvalaraCode(
    settings.shippingTaxCode ?? AVALARA_DEFAULT_SHIPPING_TAX_CODE,
    AVALARA_MAX_TAX_CODE_LENGTH,
    'shippingTaxCode',
  )

  const shipTo = toAvalaraAddress(input.to, 'to')
  const shipFrom = input.from === undefined ? undefined : toAvalaraAddress(input.from, 'from')
  if (shipTo.country === 'US' && shipTo.postalCode === undefined) {
    throw new TypeError(
      "AvaTax needs to.zip for a US destination (e.g. to: { country: 'US', state: 'CA', zip: '90002' }).",
    )
  }
  if (shipTo.country === 'US' && shipTo.region === undefined) {
    throw new TypeError(
      "AvaTax needs to.state for a US destination (the two-letter state code, e.g. 'CA').",
    )
  }
  if (shipTo.country === 'CA' && shipTo.region === undefined) {
    throw new TypeError(
      "AvaTax needs to.state for a Canadian destination (the two-letter province code, e.g. 'ON').",
    )
  }

  const entityUseCode = toEntityUseCode(input.customerExemptionType)

  const items = input.lineItems ?? []
  let lines: AvalaraLineItem[]
  if (items.length > 0) {
    lines = items.map(toAvalaraLine)
    if (input.amount !== undefined) assertAmountMatchesLines(input.amount, items, lines)
  } else if (input.amount !== undefined) {
    lines = [{ number: '1', quantity: 1, amount: input.amount }]
  } else {
    throw new TypeError(
      'calculateTax() needs lineItems (preferred: tax codes and discounts apply per line) or ' +
        'amount (the order total excluding shipping).',
    )
  }
  if (input.shipping > 0) {
    lines.push({
      number: AVALARA_SHIPPING_LINE_NUMBER,
      quantity: 1,
      amount: input.shipping,
      taxCode: shippingTaxCode,
    })
  }

  return {
    type: 'SalesOrder',
    commit: false,
    date: settings.date,
    customerCode,
    ...(entityUseCode === undefined ? {} : { entityUseCode }),
    addresses: { ...(shipFrom === undefined ? {} : { shipFrom }), shipTo },
    lines,
  }
}

/**
 * Builds a `GET /taxrates/bypostalcode` request from a core rate address.
 * AvaTax's rate lookup covers US ZIP codes only and takes the five-digit ZIP
 * (a ZIP+4 is cut to its first five digits); `state` and `city` are not part
 * of the lookup.
 *
 * Run the core's `assertTaxRateAddress()` on the address first (the
 * provider does).
 *
 * @param address - A checked core rate address.
 * @returns The postal code and country.
 * @throws {TypeError} When the country is not the US, or the ZIP is malformed.
 */
export const toAvalaraRateRequest = (address: TaxRateAddress): AvalaraRateRequest => {
  const country = address.country.trim().toUpperCase()
  if (country !== 'US') {
    throw new TypeError(
      `AvaTax rate lookups cover US ZIP codes only, got country ${JSON.stringify(country)}; ` +
        'use calculateTax() for the tax on an order to another country.',
    )
  }
  const zip = (address.zip ?? '').trim()
  assertPostalCode(zip, country, 'address.zip')
  return { postalCode: zip.slice(0, 5), country }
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
 * Reads a rate, which must be a decimal fraction between 0 and 1.
 * @param value - The field value.
 * @returns The rate, or `undefined` when absent, non-numeric or out of range.
 */
const toRate = (value: unknown): number | undefined => {
  const rate = toFiniteNumber(value)
  return rate !== undefined && rate >= 0 && rate <= 1 ? rate : undefined
}

/**
 * Reads which address sourced the lines' tax.
 * @param lines - The response lines.
 * @returns `'origin'` or `'destination'` when every line that reports one agrees, else `undefined`.
 */
const readTaxSource = (lines: readonly Record<string, unknown>[]): string | undefined => {
  const sources = new Set(lines.map((line) => line.sourcing).filter((value) => value !== undefined))
  if (sources.size !== 1) return undefined
  const [source] = sources
  if (source === 'Origin') return 'origin'
  if (source === 'Destination') return 'destination'
  return undefined
}

/**
 * Maps a `POST /transactions/create` response body to the core result.
 *
 * `totalAmount`, `totalTaxable` and `totalTax` must be non-negative numbers
 * and `lines` an array holding the shipping line when one was sent — a
 * missing one is a malformed answer, never a zero tax.
 *
 * - `hasNexus` is `true` when AvaTax charged tax or reported a jurisdiction
 *   that did not exclude the line for lack of nexus (`nonTaxableType` other
 *   than `'NexusRule'`).
 * - `rate` is `totalTax ÷ totalTaxable` (`0` when nothing was taxable).
 * - `freightTaxable` is whether AvaTax taxed part of the shipping line;
 *   `false` without nexus, or when no shipping was charged.
 * - The breakdown sums the customer-charged (`details`, not non-passthrough)
 *   tax of every line by jurisdiction type: State, County, City, Special.
 * - `taxSource` is `'origin'` / `'destination'` when every line agrees.
 *
 * @param body - The parsed response body (AvaTax's `TransactionModel`).
 * @param request - The request the body answers.
 * @returns The result, or what was wrong with the body.
 */
export const parseAvalaraTransaction = (
  body: Record<string, unknown>,
  request: AvalaraTransactionRequest,
): AvalaraParseResult<TaxCalculationResult> => {
  const orderTotalAmount = toAmount(body.totalAmount)
  if (orderTotalAmount === undefined) {
    return { ok: false, problem: 'totalAmount is missing or not a non-negative number' }
  }
  const taxableAmount = toAmount(body.totalTaxable)
  if (taxableAmount === undefined) {
    return { ok: false, problem: 'totalTaxable is missing or not a non-negative number' }
  }
  const amountToCollect = toAmount(body.totalTax)
  if (amountToCollect === undefined) {
    return { ok: false, problem: 'totalTax is missing or not a non-negative number' }
  }
  if (!Array.isArray(body.lines) || !body.lines.every(isRecord)) {
    return { ok: false, problem: 'lines is missing or not an array of line objects' }
  }
  const lines: Record<string, unknown>[] = body.lines

  const details = lines.flatMap((line) =>
    Array.isArray(line.details) ? line.details.filter(isRecord) : [],
  )
  const hasNexus =
    amountToCollect > 0 || details.some((detail) => detail.nonTaxableType !== 'NexusRule')

  let freightTaxable = false
  if (request.lines.some((line) => line.number === AVALARA_SHIPPING_LINE_NUMBER)) {
    const freight = lines.find((line) => line.lineNumber === AVALARA_SHIPPING_LINE_NUMBER)
    if (freight === undefined) {
      return {
        ok: false,
        problem: `the shipping line '${AVALARA_SHIPPING_LINE_NUMBER}' is missing`,
      }
    }
    const freightTaxableAmount = toAmount(freight.taxableAmount)
    if (freightTaxableAmount === undefined) {
      return {
        ok: false,
        problem: 'the shipping line taxableAmount is missing or not a non-negative number',
      }
    }
    freightTaxable = hasNexus && freightTaxableAmount > 0
  }

  const result: TaxCalculationResult = {
    orderTotalAmount,
    taxableAmount,
    amountToCollect,
    rate: taxableAmount > 0 ? roundDecimal(amountToCollect / taxableAmount, RATE_DECIMALS) : 0,
    hasNexus,
    freightTaxable,
  }
  const taxSource = readTaxSource(lines)
  if (taxSource !== undefined) result.taxSource = taxSource

  const breakdown: NonNullable<TaxCalculationResult['breakdown']> = {}
  for (const detail of details) {
    if (detail.isNonPassThru === true) continue
    const type = toNonEmptyString(detail.jurisdictionType) ?? toNonEmptyString(detail.jurisType)
    const key =
      type !== undefined && Object.hasOwn(JURISDICTION_BREAKDOWN, type)
        ? JURISDICTION_BREAKDOWN[type]
        : undefined
    const tax = toAmount(detail.tax)
    if (key === undefined || tax === undefined) continue
    breakdown[key] = roundDecimal((breakdown[key] ?? 0) + tax, MONEY_DECIMALS)
  }
  if (Object.keys(breakdown).length > 0) result.breakdown = breakdown
  return { ok: true, value: result }
}

/**
 * Maps a `GET /taxrates/bypostalcode` response body to the core result.
 *
 * `totalRate` is required and must be a fraction from 0 to 1. `stateRate`,
 * `countyRate` and `cityRate` sum the `rates` entries of that jurisdiction
 * type and are present only when AvaTax listed one; special districts count
 * toward `combinedRate` only. `country` and `zip` are the request's — AvaTax
 * does not echo them — and `state` / `freightTaxable` are absent because
 * AvaTax does not report them here.
 *
 * @param body - The parsed response body (AvaTax's `TaxRateModel`).
 * @param request - The request the body answers.
 * @returns The result, or what was wrong with the body.
 */
export const parseAvalaraRate = (
  body: Record<string, unknown>,
  request: AvalaraRateRequest,
): AvalaraParseResult<TaxRateResult> => {
  const combinedRate = toRate(body.totalRate)
  if (combinedRate === undefined) {
    return { ok: false, problem: 'totalRate is missing or not a fraction from 0 to 1' }
  }
  const result: TaxRateResult = {
    country: request.country,
    zip: request.postalCode,
    combinedRate,
  }
  const rates = Array.isArray(body.rates) ? body.rates.filter(isRecord) : []
  for (const [field, type] of RATE_FIELDS) {
    const parts = rates.filter((entry) => entry.type === type).map((entry) => toRate(entry.rate))
    if (parts.length === 0) continue
    if (parts.some((part) => part === undefined)) {
      return { ok: false, problem: `a ${type} entry of rates has no rate from 0 to 1` }
    }
    result[field] = roundDecimal(
      parts.reduce<number>((sum, part) => sum + (part ?? 0), 0),
      RATE_DECIMALS,
    )
  }
  return { ok: true, value: result }
}
