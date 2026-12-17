/**
 * Type definitions for the sales tax core interface.
 *
 * Every money amount is in the order currency's MAJOR unit as a decimal
 * (`19.99` for $19.99) — never in cents — and every rate is a decimal
 * fraction (`0.0975` for 9.75 %), never a percentage.
 *
 * @module
 */

/**
 * A postal address used to decide which jurisdictions tax an order.
 */
export interface TaxAddress {
  /** Two-letter ISO 3166-1 alpha-2 country code, e.g. `'US'`, `'CA'`, `'DE'`. */
  country: string
  /** State, province or region code, e.g. `'CA'` for California or `'ON'` for Ontario. */
  state?: string
  /** Postal code, e.g. `'90404'`, `'90404-3370'` or `'V5K 0A1'`. */
  zip?: string
  /** City name. */
  city?: string
  /** Street address (improves rooftop accuracy where providers support it). */
  street?: string
}

/**
 * The address a tax rate lookup takes: a postal code with its country, and
 * optionally the state and city to disambiguate a code that spans
 * jurisdictions. `zip` is required at runtime (see `assertTaxRateAddress()`).
 */
export type TaxRateAddress = Pick<TaxAddress, 'zip' | 'country' | 'state' | 'city'>

/**
 * One line of an order.
 */
export interface TaxLineItem {
  /** Your identifier for the line (echoed by providers that return per-line detail). */
  id?: string
  /** How many units; a positive number. */
  quantity: number
  /** Price of ONE unit in the major currency unit (`19.99`), before discount. */
  unitPrice: number
  /**
   * Total discount for the WHOLE line in the major currency unit — not per
   * unit, and not a percentage. Never more than `quantity × unitPrice`.
   */
  discount?: number
  /**
   * The provider's product tax code for what is sold (e.g. TaxJar's `'31000'`
   * for digital goods). Omit for fully taxable tangible goods.
   */
  productTaxCode?: string
}

/**
 * What to calculate tax for: where the order ships from and to, and what it
 * costs. Give `lineItems` (preferred: product tax codes and discounts apply per
 * line) or `amount`, or both.
 */
export interface TaxCalculationInput {
  /**
   * Where the order ships from. Omit to let the provider use the origin
   * addresses configured on your account.
   */
  from?: TaxAddress
  /** Where the order ships to (the customer's address). */
  to: TaxAddress
  /**
   * Order total EXCLUDING shipping, in the major currency unit. Optional when
   * `lineItems` is given; required otherwise.
   */
  amount?: number
  /** Shipping charged to the customer, in the major currency unit (`0` for none). */
  shipping: number
  /** The order's lines. */
  lineItems?: TaxLineItem[]
  /**
   * The customer's exemption type, in the provider's vocabulary (TaxJar:
   * `'wholesale'`, `'government'`, `'marketplace'`, `'other'`, `'non_exempt'`).
   */
  customerExemptionType?: string
}

/**
 * The tax a provider calculated for an order.
 */
export interface TaxCalculationResult {
  /** Order total the tax was calculated on, including shipping, in the major currency unit. */
  orderTotalAmount: number
  /** The part of the order that is taxable, in the major currency unit. */
  taxableAmount: number
  /** The tax to charge the customer, in the major currency unit. */
  amountToCollect: number
  /** Overall rate applied, as a decimal fraction (`0.0975` = 9.75 %). */
  rate: number
  /**
   * Whether you have nexus (an obligation to collect) in the destination. When
   * `false`, `amountToCollect` is `0` because nothing is owed there.
   */
  hasNexus: boolean
  /** Whether shipping is taxable in the destination. */
  freightTaxable: boolean
  /** Which address sourced the rate: `'origin'` or `'destination'`, when known. */
  taxSource?: string
  /** Tax to collect per jurisdiction level, where the provider reports it (US orders). */
  breakdown?: {
    /** State tax to collect. */
    stateTaxCollectable?: number
    /** County tax to collect. */
    countyTaxCollectable?: number
    /** City tax to collect. */
    cityTaxCollectable?: number
    /** Special district tax to collect. */
    specialTaxCollectable?: number
  }
}

/**
 * The sales tax rate for a location.
 */
export interface TaxRateResult {
  /** Two-letter ISO 3166-1 alpha-2 country code. */
  country: string
  /** State, province or region code, when the provider reports one. */
  state?: string
  /** The postal code the rate is for. */
  zip: string
  /** Combined rate of every jurisdiction, as a decimal fraction (`0.0975` = 9.75 %). */
  combinedRate: number
  /** State rate, as a decimal fraction. */
  stateRate?: number
  /** County rate, as a decimal fraction. */
  countyRate?: number
  /** City rate, as a decimal fraction. */
  cityRate?: number
  /** Whether shipping is taxable there, when the provider reports it. */
  freightTaxable?: boolean
}

/**
 * Sales tax provider interface. Bond packages (e.g.
 * `@molecule/api-tax-taxjar`) export an implementation for `setProvider()`.
 */
export interface TaxProvider {
  /** Provider name, e.g. `'taxjar'`. */
  readonly name: string

  /**
   * Calculates the tax to collect on an order.
   *
   * @param input - Origin, destination, amounts and lines of the order.
   * @returns The tax to collect and how it was derived.
   */
  calculateTax(input: TaxCalculationInput): Promise<TaxCalculationResult>

  /**
   * Looks up the sales tax rate for a postal code.
   *
   * @param address - The postal code and country (plus state / city to disambiguate).
   * @returns The combined rate and, where known, each jurisdiction's part.
   */
  getRate(address: TaxRateAddress): Promise<TaxRateResult>
}
