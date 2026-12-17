/**
 * Type definitions for the Avalara AvaTax sales tax bond.
 *
 * @module
 */

/**
 * Settings for `createProvider()`.
 */
export interface AvalaraProviderOptions {
  /** How long one AvaTax request may take before it is aborted, in milliseconds (default 10 s). */
  timeoutMs?: number
  /**
   * The AvaTax tax code of the shipping line (default `'FR020100'`, AvaTax's
   * "shipping only, common carrier, FOB destination"). Up to 25 characters.
   */
  shippingTaxCode?: string
  /**
   * The `customerCode` sent with every calculation (default
   * `'molecule-guest'`). AvaTax applies the exemption certificates filed under
   * this code, so set it only to a code whose certificates every order may
   * use. Up to 50 characters.
   */
  customerCode?: string
}

/**
 * Settings for one client request (`fetchAvalaraTransaction()` /
 * `fetchAvalaraRate()`).
 */
export interface AvalaraRequestOptions {
  /** How long the request may take before it is aborted, in milliseconds (default 10 s). */
  timeoutMs?: number
}

/**
 * Settings for `toAvalaraTransactionRequest()`.
 */
export interface AvalaraTransactionSettings {
  /** The transaction date, `YYYY-MM-DD`; AvaTax uses the rates in force that day. */
  date: string
  /** The `customerCode` to send (default `AVALARA_DEFAULT_CUSTOMER_CODE`). */
  customerCode?: string
  /** The tax code of the shipping line (default `AVALARA_DEFAULT_SHIPPING_TAX_CODE`). */
  shippingTaxCode?: string
}

/**
 * One address of a `POST /transactions/create` request, as AvaTax names its
 * fields (`AddressLocationInfo`).
 */
export interface AvalaraAddress {
  /** Street address. */
  line1?: string
  /** City. */
  city?: string
  /** State, province or region code. */
  region?: string
  /** Two-letter country code. */
  country: string
  /** Postal code. */
  postalCode?: string
}

/**
 * One line of a `POST /transactions/create` request, as AvaTax names its
 * fields (`LineItemModel`).
 */
export interface AvalaraLineItem {
  /** The line number, unique within the transaction. */
  number: string
  /** Units sold. */
  quantity: number
  /** The net amount of the WHOLE line (quantity × unit price − discount). */
  amount: number
  /** AvaTax tax code of what is sold. */
  taxCode?: string
  /** Your own reference for the line; it does not affect the calculation. */
  ref1?: string
}

/**
 * The body of a `POST /transactions/create` request (`CreateTransactionModel`)
 * for an unrecorded estimate. Build it from a core `TaxCalculationInput` with
 * `toAvalaraTransactionRequest()`.
 */
export interface AvalaraTransactionRequest {
  /** Always `'SalesOrder'`: a calculation AvaTax does not record. */
  type: 'SalesOrder'
  /** Never commit: a `SalesOrder` is an estimate only. */
  commit: false
  /** Your AvaTax company code; the account's default company when absent. */
  companyCode?: string
  /** The transaction date, `YYYY-MM-DD`. */
  date: string
  /** The customer code (exemption certificates filed under it apply). */
  customerCode: string
  /** The customer's entity use code (exemption reason), e.g. `'A'` for federal government. */
  entityUseCode?: string
  /** Where the order ships from and to. */
  addresses: {
    /** Origin address. */
    shipFrom?: AvalaraAddress
    /** Destination address. */
    shipTo: AvalaraAddress
  }
  /** The order's lines, the shipping line last. */
  lines: AvalaraLineItem[]
}

/**
 * A `GET /taxrates/bypostalcode` request. Build it with `toAvalaraRateRequest()`.
 */
export interface AvalaraRateRequest {
  /** The five-digit US ZIP code. */
  postalCode: string
  /** The country code; AvaTax's postal-code lookup covers only `'US'`. */
  country: 'US'
}

/**
 * The outcome of reading an AvaTax response body: the mapped value, or what
 * was wrong with the body.
 */
export type AvalaraParseResult<T> = { ok: true; value: T } | { ok: false; problem: string }
