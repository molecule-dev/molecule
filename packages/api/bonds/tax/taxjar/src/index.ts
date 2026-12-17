/**
 * TaxJar sales tax provider for molecule.dev.
 *
 * @see https://developers.taxjar.com/api/reference/
 *
 * @example
 * ```typescript
 * import { calculateTax, getTaxRate, setProvider } from '@molecule/api-tax'
 * import { createProvider, provider } from '@molecule/api-tax-taxjar'
 *
 * // Bond TaxJar once at startup (reads TAXJAR_API_KEY on each call).
 * setProvider(provider)
 * // …or with a longer timeout:
 * // setProvider(createProvider({ timeoutMs: 20_000 }))
 *
 * const tax = await calculateTax({
 *   from: { country: 'US', state: 'CA', zip: '92093', city: 'La Jolla' },
 *   to: { country: 'US', state: 'CA', zip: '90002', city: 'Los Angeles' },
 *   shipping: 1.5,
 *   lineItems: [{ id: '1', quantity: 1, unitPrice: 15, productTaxCode: '20010' }],
 * })
 * // e.g. { orderTotalAmount: 16.5, taxableAmount: 15, amountToCollect: 1.35, rate: 0.09,
 * //        hasNexus: true, freightTaxable: false, taxSource: 'destination', breakdown: { … } }
 *
 * const rate = await getTaxRate({ zip: '90404', country: 'US', city: 'Santa Monica' })
 * // e.g. { country: 'US', state: 'CA', zip: '90404', combinedRate: 0.1025,
 * //        stateRate: 0.0625, countyRate: 0.01, cityRate: 0, freightTaxable: false }
 * ```
 * @remarks
 * - **Zero dependencies — talks to TaxJar's Sales Tax API v2 with the
 *   runtime's global `fetch`**: `POST /taxes` for `calculateTax()` and
 *   `GET /rates/{zip}` for `getRate()`, with the token in an
 *   `Authorization: Bearer` header, redirects refused, and a 10 s timeout
 *   (`createProvider({ timeoutMs })`). There is no automatic retry; both calls
 *   only read, so retrying a failure is safe.
 * - **Configuration is lazy and env-driven**, read on EACH call — never at
 *   import time: `TAXJAR_API_KEY` (required; a missing one throws a tagged
 *   config-missing error, a clean 503 / `config.notConfigured`),
 *   `TAXJAR_SANDBOX` (optional; `true` sends requests to
 *   `https://api.sandbox.taxjar.com/v2`, which needs a sandbox token — a value
 *   other than true / false, 1 / 0, yes / no or on / off throws rather than
 *   silently picking production) and `TAXJAR_BASE_URL` (optional; replaces
 *   the base URL for an egress proxy or test double, and wins over
 *   `TAXJAR_SANDBOX`).
 * - **Input is checked twice before any request**: the core's
 *   `assertTaxCalculationInput()` / `assertTaxRateAddress()`, then TaxJar's own
 *   rules — a US destination needs `to.zip` (5-digit ZIP or ZIP+4) and
 *   `to.state`, a Canadian one `to.state` (the province), quantities are whole
 *   units, and `customerExemptionType` is one of `wholesale`, `government`,
 *   `marketplace`, `other`, `non_exempt`. Each failure names the field.
 *   Country and state codes are sent uppercase and blank strings are dropped.
 * - **Nexus comes from your TaxJar account.** Orders shipped where you have
 *   no nexus resolve `hasNexus: false` with `amountToCollect: 0`. Omit `from`
 *   to use the origin address on file in TaxJar.
 * - **Answers are checked before they are returned.** With nexus, a missing or
 *   non-numeric `taxable_amount`, `amount_to_collect`, `rate` (must be a
 *   fraction from 0 to 1) or `freight_taxable` rejects — a malformed answer
 *   never becomes a zero tax. Rates TaxJar sends as decimal strings
 *   (`'0.0975'`) become numbers; for EU countries `combinedRate` is TaxJar's
 *   `standard_rate`. The breakdown carries TaxJar's state, county, city and
 *   special-district amounts (US orders).
 * - **No usable answer throws `TaxJarApiError`** — an invalid token (401), an
 *   address or order TaxJar rejects (400 / 404 / 422, with TaxJar's
 *   `title` / `detail`), a rate limit (429), any other non-2xx, a network
 *   failure, a timeout, or an unusable body — carrying `status`, `title`,
 *   `detail` and `body`, after reporting the class through `trackBondFailure`
 *   (never the address or token). It is deliberately NOT tagged with
 *   `statusCode` / `errorKey`, so the API middleware returns its generic 500
 *   instead of echoing TaxJar's status. Catch it at checkout to ask the
 *   customer to check their address when `status` is 400, 404 or 422.
 * - **The postal code is checked where it enters the URL** (`fetchTaxJarRate()`)
 *   and percent-encoded, so no value can reach another TaxJar endpoint.
 *
 * @module
 */

export * from './browser-guard.js'
export * from './client.js'
export * from './errors.js'
export * from './mapping.js'
export * from './provider.js'
export * from './secrets.js'
export * from './types.js'
