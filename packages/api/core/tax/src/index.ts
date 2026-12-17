/**
 * Sales tax calculation core interface for molecule.dev.
 *
 * Defines the standard interface for server-side sales tax providers
 * (TaxJar, …): how much tax to charge on an order shipped from one address to
 * another, and what the rate is for a postal code. Bond a concrete provider
 * such as `@molecule/api-tax-taxjar` with `setProvider()`, then call
 * `calculateTax()` at checkout and `getTaxRate()` for estimates.
 *
 * @example
 * ```typescript
 * import { calculateTax, getTaxRate, setProvider } from '@molecule/api-tax'
 * import { provider } from '@molecule/api-tax-taxjar'
 *
 * // Bond a provider once at startup.
 * setProvider(provider)
 *
 * // At checkout, on the server, from the cart you priced yourself.
 * const tax = await calculateTax({
 *   from: { country: 'US', state: 'CA', zip: '92093', city: 'La Jolla' },
 *   to: { country: 'US', state: 'CA', zip: '90002', city: 'Los Angeles', street: '1335 E 103rd St' },
 *   shipping: 1.5, // major currency unit: $1.50
 *   lineItems: [{ id: 'sku-1', quantity: 1, unitPrice: 15, productTaxCode: '20010' }],
 * })
 * // e.g. { orderTotalAmount: 16.5, taxableAmount: 15, amountToCollect: 1.35, rate: 0.09,
 * //     hasNexus: true, freightTaxable: false, taxSource: 'destination',
 * //     breakdown: { stateTaxCollectable: 0.98, countyTaxCollectable: 0.15, … } }
 * const total = 15 + 1.5 + tax.amountToCollect
 *
 * // A rate estimate for a postal code (no order needed).
 * const { combinedRate } = await getTaxRate({ zip: '90404', country: 'US' })
 * // e.g. 0.1025 (10.25 %)
 * ```
 * @remarks
 * - **Amounts are in the major currency unit, as decimals** — `19.99` for
 *   $19.99, never `1999` cents (Stripe-style integer cents are 100× too much
 *   and produce 100× the tax). Convert before calling, and convert
 *   `amountToCollect` back (`Math.round(amountToCollect * 100)`) before
 *   charging in cents.
 * - **Rates are decimal fractions** — `0.0975` means 9.75 %. Multiply by 100
 *   only to display.
 * - **Calculate on the server from prices you looked up yourself.** Never
 *   take amounts, discounts or the tax total from the client: tax is part of
 *   the charge, so a client-supplied amount is a client-chosen price.
 * - **`lineItems` beats `amount`.** Product tax codes (`productTaxCode`) and
 *   per-line `discount`s only apply per line; with `amount` alone everything
 *   is taxed as general tangible goods. `discount` is the WHOLE line's
 *   discount in currency units — not per unit, not a percentage.
 * - **`shipping` is required** (pass `0` for none): whether freight is
 *   taxable depends on the destination (`freightTaxable`).
 * - **Every input is checked before the provider is called.** Unknown fields
 *   (`postalCode`, `price`, `line1`) are rejected rather than ignored, so a
 *   misnamed field cannot silently drop out of the calculation; the error
 *   names the field and the type's real fields. `assertTaxCalculationInput()`
 *   and `assertTaxRateAddress()` are exported for code that wants the same
 *   checks earlier (e.g. on a request body).
 * - **`hasNexus: false` means nothing is owed** — `amountToCollect` is `0`
 *   because you have no obligation to collect in that destination (nexus is
 *   configured in your provider account), not because the call failed.
 * - **A failure REJECTS; it never resolves a zero.** A missing provider, an
 *   unconfigured key, an invalid address the provider rejects, an outage and
 *   a malformed answer all reject. Do not catch and continue with `0` tax:
 *   fail the checkout step (or retry) so you never under-collect.
 * - **Countries are two-letter ISO 3166-1 alpha-2 codes** (`'US'`, not
 *   `'USA'`), accepted in either case. Give `zip` and `state` wherever you
 *   have them: providers need them for US destinations (TaxJar also needs
 *   the province for Canada), and bonds name a missing one before any
 *   request.
 * - **Rates are estimates; `calculateTax()` is the amount to charge.** A
 *   postal code can span several jurisdictions, so pass `city` / `state` to
 *   `getTaxRate()` where you have them, and never multiply a rate by a cart
 *   total to charge tax.
 *
 * @module
 */

export * from './browser-guard.js'
export * from './provider.js'
export * from './types.js'
export * from './validation.js'
