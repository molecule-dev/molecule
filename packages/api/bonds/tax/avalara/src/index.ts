/**
 * Avalara AvaTax sales tax provider for molecule.dev.
 *
 * @see https://developer.avalara.com/api-reference/avatax/rest/v2/
 *
 * @example
 * ```typescript
 * import { calculateTax, getTaxRate, setProvider } from '@molecule/api-tax'
 * import { createProvider, provider } from '@molecule/api-tax-avalara'
 *
 * // Bond AvaTax once at startup (reads AVALARA_ACCOUNT_ID / AVALARA_LICENSE_KEY on each call).
 * setProvider(provider)
 * // …or with a longer timeout:
 * // setProvider(createProvider({ timeoutMs: 20_000 }))
 *
 * const tax = await calculateTax({
 *   from: { country: 'US', state: 'WA', zip: '98110', city: 'Bainbridge Island', street: '100 Ravine Lane NE' },
 *   to: { country: 'US', state: 'CA', zip: '92612', city: 'Irvine', street: '18300 Von Karman Ave' },
 *   shipping: 5,
 *   lineItems: [{ id: 'sku-1', quantity: 2, unitPrice: 50, productTaxCode: 'P0000000' }],
 * })
 * // e.g. { orderTotalAmount: 105, taxableAmount: 100, amountToCollect: 7.75, rate: 0.0775,
 * //        hasNexus: true, freightTaxable: false, taxSource: 'destination',
 * //        breakdown: { stateTaxCollectable: 6, countyTaxCollectable: 0.25, specialTaxCollectable: 1.5 } }
 *
 * const rate = await getTaxRate({ zip: '92612', country: 'US' })
 * // e.g. { country: 'US', zip: '92612', combinedRate: 0.0775, stateRate: 0.06, countyRate: 0.0025 }
 * ```
 * @remarks
 * - **Zero dependencies — talks to the AvaTax REST API v2 with the runtime's
 *   global `fetch`**: `POST /transactions/create` for `calculateTax()` and
 *   `GET /taxrates/bypostalcode` for `getRate()`, with HTTP Basic
 *   credentials (`AVALARA_ACCOUNT_ID:AVALARA_LICENSE_KEY`), the
 *   `X-Avalara-Client` header AvaTax requires, redirects refused, and a 10 s
 *   timeout (`createProvider({ timeoutMs })`). There is no automatic retry;
 *   neither call records anything, so retrying a failure is safe.
 * - **`calculateTax()` never records a transaction.** It sends a `SalesOrder`
 *   with `commit: false` — AvaTax's unrecorded estimate — dated today (UTC).
 *   Record the sale itself for filing in AvaTax (a `SalesInvoice`) your own
 *   way; this bond only calculates.
 * - **Configuration is lazy and env-driven**, read on EACH call — never at
 *   import time: `AVALARA_ACCOUNT_ID` and `AVALARA_LICENSE_KEY` (required; a
 *   missing one throws a tagged config-missing error, a clean 503 /
 *   `config.notConfigured`; an account ID that is not all digits throws
 *   without echoing it), `AVALARA_COMPANY_CODE` (optional; the company whose
 *   nexus applies, else the account's default company), `AVALARA_SANDBOX`
 *   (optional; `true` sends requests to `https://sandbox-rest.avatax.com/api/v2`,
 *   which needs sandbox credentials — a value other than true / false, 1 / 0,
 *   yes / no or on / off throws rather than silently picking production) and
 *   `AVALARA_BASE_URL` (optional; replaces the base URL for an egress proxy or
 *   test double, and wins over `AVALARA_SANDBOX`).
 * - **How the order is sent:** `from` / `to` become `shipFrom` / `shipTo`
 *   (`street` → `line1`, `state` → `region`, `zip` → `postalCode`). Pass
 *   `from` (where you ship from): AvaTax sources tax from it in origin-based
 *   states, and without it only `shipTo` is sent. Each line item becomes one
 *   line whose `amount` is the whole line's net value (quantity × unit price −
 *   discount), with `productTaxCode` as its AvaTax `taxCode` (e.g.
 *   `'P0000000'` tangible goods, `'NT'` not taxable; omit for AvaTax's
 *   default) and `id` as its `ref1`. `amount` alone becomes one line.
 *   Shipping above `0` is one more line under `FR020100` (shipping by common
 *   carrier, FOB destination; `createProvider({ shippingTaxCode })` to change
 *   it). `customerExemptionType` is sent as the AvaTax entity use code (e.g.
 *   `'A'` federal government, `'B'` state government, `'G'` resale).
 * - **Input is checked twice before any request**: the core's
 *   `assertTaxCalculationInput()` / `assertTaxRateAddress()`, then AvaTax's
 *   own rules — a US destination needs `to.zip` (5-digit ZIP or ZIP+4) and
 *   `to.state`, a Canadian one `to.state` (the province); streets and cities
 *   fit 50 characters, postal codes 11, tax codes and entity use codes 25,
 *   ids 250; `customerExemptionType` is not one of TaxJar's words
 *   (`wholesale`, `government`, `marketplace`, `other`, `non_exempt` — the
 *   error names the entity use code to send instead); and an `amount` given
 *   beside `lineItems` matches their total (before or after line discounts),
 *   since AvaTax taxes the lines. Each failure names the field.
 * - **Nexus comes from your AvaTax company.** `hasNexus` is `false` when
 *   AvaTax charged nothing and every jurisdiction it reported was excluded
 *   for lack of nexus (`NexusRule`) — or it reported none — and then
 *   `amountToCollect` is `0`.
 * - **Answers are checked before they are returned.** A missing or negative
 *   `totalAmount`, `totalTaxable` or `totalTax`, missing `lines`, or a
 *   missing shipping line rejects — a malformed answer never becomes a zero
 *   tax. `rate` is `totalTax ÷ totalTaxable`. `freightTaxable` is whether
 *   AvaTax taxed the shipping line (`false` with `shipping: 0`, since no
 *   shipping line is sent). The breakdown sums the tax charged to the
 *   customer per State, County, City and Special jurisdiction (non-passthrough
 *   taxes the seller pays are left out). `taxSource` is `'origin'` or
 *   `'destination'` when every line agrees.
 * - **`getRate()` covers US ZIP codes only** — AvaTax's rate lookup takes a
 *   five-digit ZIP (a ZIP+4 is cut to five digits; `state` and `city` are not
 *   part of the lookup), assumes general tangible goods sold at a retail
 *   location, and is rate limited (429). Another country rejects with a
 *   `TypeError` before any request. The result has `combinedRate` and the
 *   state / county / city rates AvaTax lists; special districts count toward
 *   `combinedRate` only. Use `calculateTax()` for the amount to charge.
 * - **No usable answer throws `AvalaraApiError`** — wrong credentials (401),
 *   an address or order AvaTax rejects (400, with AvaTax's error `code` and
 *   message), a rate limit (429), any other non-2xx, a network failure, a
 *   timeout, or an unusable body — carrying `status`, `code`, `detail` and
 *   `body`, after reporting the class through `trackBondFailure` (with
 *   AvaTax's error code only — never the address, message or credentials).
 *   It is deliberately NOT tagged with `statusCode` / `errorKey`, so the API
 *   middleware returns its generic 500 instead of echoing AvaTax's status.
 *   Catch it at checkout to ask the customer to check their address when
 *   `status` is 400 with an address `code` (`InvalidAddress`,
 *   `AddressLocationNotFound`, `InvalidPostalCode`).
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
