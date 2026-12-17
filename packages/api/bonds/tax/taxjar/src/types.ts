/**
 * Type definitions for the TaxJar sales tax bond.
 *
 * @module
 */

/**
 * Settings for `createProvider()`.
 */
export interface TaxJarProviderOptions {
  /** How long one TaxJar request may take before it is aborted, in milliseconds (default 10 s). */
  timeoutMs?: number
}

/**
 * Settings for one client request (`fetchTaxJarTax()` / `fetchTaxJarRate()`).
 */
export interface TaxJarRequestOptions {
  /** How long the request may take before it is aborted, in milliseconds (default 10 s). */
  timeoutMs?: number
}

/**
 * A customer exemption type TaxJar accepts as `exemption_type`.
 */
export type TaxJarExemptionType =
  'wholesale' | 'government' | 'marketplace' | 'other' | 'non_exempt'

/**
 * One line of a `POST /taxes` request, as TaxJar names its fields.
 */
export interface TaxJarLineItem {
  /** Line identifier. */
  id?: string
  /** Units sold; TaxJar takes whole units. */
  quantity: number
  /** Price of one unit. */
  unit_price: number
  /** Discount for the whole line. */
  discount?: number
  /** TaxJar product tax code. */
  product_tax_code?: string
}

/**
 * The body of a `POST /taxes` request, as TaxJar names its fields. Build it
 * from a core `TaxCalculationInput` with `toTaxJarTaxesRequest()`.
 */
export interface TaxJarTaxesRequest {
  /** Origin country code. */
  from_country?: string
  /** Origin postal code. */
  from_zip?: string
  /** Origin state code. */
  from_state?: string
  /** Origin city. */
  from_city?: string
  /** Origin street address. */
  from_street?: string
  /** Destination country code. */
  to_country: string
  /** Destination postal code. */
  to_zip?: string
  /** Destination state code. */
  to_state?: string
  /** Destination city. */
  to_city?: string
  /** Destination street address. */
  to_street?: string
  /** Order total excluding shipping. */
  amount?: number
  /** Shipping charged. */
  shipping: number
  /** The customer's exemption type. */
  exemption_type?: TaxJarExemptionType
  /** The order's lines. */
  line_items?: TaxJarLineItem[]
}

/**
 * A `GET /rates/{zip}` request: the postal code for the path and the query
 * parameters that disambiguate it. Build it with `toTaxJarRateRequest()`.
 */
export interface TaxJarRateRequest {
  /** The postal code (placed in the URL path, encoded). */
  zip: string
  /** Country code (query parameter). */
  country: string
  /** State code (query parameter). */
  state?: string
  /** City (query parameter). */
  city?: string
}

/**
 * The outcome of reading a TaxJar response body: the mapped value, or what
 * was wrong with the body.
 */
export type TaxJarParseResult<T> = { ok: true; value: T } | { ok: false; problem: string }
