/**
 * Xero accounting provider for molecule.dev.
 *
 * @see https://developer.xero.com/documentation/api/accounting/overview
 *
 * @example
 * ```typescript
 * import { createInvoice, setProvider, upsertContact } from '@molecule/api-accounting'
 * import { createProvider, provider, verifyWebhookSignature } from '@molecule/api-accounting-xero'
 *
 * // Bond Xero once at startup (reads XERO_ACCESS_TOKEN / XERO_TENANT_ID on each call).
 * setProvider(provider)
 * // …or, when your app refreshes Xero tokens itself (they expire after 30 minutes):
 * // setProvider(createProvider({ accessToken: () => tokenStore.currentAccessToken() }))
 *
 * // After checkout: book the sale. Wrap it so a Xero outage never fails the
 * // checkout itself.
 * try {
 *   const contact = await upsertContact({ name: 'Ada Lovelace Ltd', email: 'billing@ada.example' })
 *   await createInvoice({
 *     type: 'receivable',
 *     contactId: contact.id,
 *     lineItems: [{ description: 'Pro plan', quantity: 1, unitAmount: 49.95, accountCode: '200' }],
 *     dueDate: '2026-12-31',
 *     reference: 'order_1234',
 *     status: 'authorised',
 *   })
 * } catch (error) {
 *   console.error('Xero sync failed; retry later', error)
 * }
 *
 * // Webhook route: verify the RAW body, then answer 200 or 401 (empty) within 5 s.
 * // app.post('/webhooks/xero', express.raw({ type: 'application/json' }), (req, res) => {
 * const rawBody = '{"events":[],"firstEventSequence":0,"lastEventSequence":0,"entropy":"S0m3r4Nd0mt3xt"}'
 * const valid = verifyWebhookSignature(rawBody, 'value of req.headers["x-xero-signature"]')
 * if (!valid) {
 *   // res.status(401).end(); return
 * }
 * // res.status(200).end(); then handle JSON.parse(rawBody).events
 * ```
 * @remarks
 * - **Zero dependencies — talks to the Xero Accounting API v2 with the
 *   runtime's global `fetch`** (`https://api.xero.com/api.xro/2.0`, 15 s
 *   timeout, `redirect: 'error'` so the bearer token is never replayed to
 *   another host), and verifies webhooks with `node:crypto`.
 * - **Configuration is lazy and env-driven**: `XERO_ACCESS_TOKEN`,
 *   `XERO_TENANT_ID` and the optional `XERO_BASE_URL` are read on EACH call —
 *   never at import time. A missing token or tenant id throws a tagged
 *   config-missing error (clean 503 / `config.notConfigured`) naming the key.
 *   `XERO_TENANT_ID` must be the tenant GUID from `GET
 *   https://api.xero.com/connections`; anything else throws before calling
 *   Xero.
 * - **Xero access tokens expire 30 minutes after they are issued.** This
 *   bond never refreshes them: keep `XERO_ACCESS_TOKEN` current, or pass
 *   `createProvider({ accessToken: () => currentToken })` reading the token
 *   your OAuth refresh stores. An expired token fails with status 401 and a
 *   message saying so. The token needs the `accounting.contacts`,
 *   `accounting.transactions` and `accounting.settings.read` scopes.
 * - **`upsertContact()` with an `id` updates that contact.** Without one it
 *   searches for an active contact with the same name (Xero keeps names
 *   unique, case-insensitively) and updates it, or creates the contact; a
 *   create that loses a race to a concurrent call updates the contact that
 *   call created. Only `name`, `email` and `taxNumber` are written —
 *   `isCustomer` / `isSupplier` are set by Xero from the contact's invoices.
 * - **`createInvoice()` sends `LineAmountTypes: 'Exclusive'`**, so
 *   `unitAmount` is always before tax, and four-decimal unit amounts
 *   (`unitdp=4`). It makes a `DRAFT` unless `status: 'authorised'`; Xero
 *   rejects an authorised invoice whose lines lack an `accountCode`.
 *   `reference` goes to Xero's `Reference` on a sales invoice and to the
 *   `InvoiceNumber` (shown as "Reference" in Xero) on a bill. Input is
 *   validated before calling Xero: a non-GUID `contactId`, an empty
 *   `lineItems`, a non-`YYYY-MM-DD` `dueDate` or `'authorized'` (American
 *   spelling) throws a `TypeError` naming the fix.
 * - **Ids are Xero GUIDs.** `getContact()` / `getInvoice()` resolve `null`
 *   for a missing record and for anything that is not a GUID (an invoice
 *   number, an email). Xero's `DELETED` status (a deleted draft) reads as
 *   `'voided'`, and `listInvoices({ status: 'voided' })` returns both.
 * - **`listInvoices()` returns 100 invoices per page, with line items**;
 *   stop at the first empty page. Dates are `YYYY-MM-DD`, amounts decimal
 *   currency units, as Xero computes them.
 * - **Failures throw `XeroApiError`** — non-2xx, network failure, timeout,
 *   or an unreadable body — carrying `status`, Xero's `type`
 *   (`ValidationException`, …), its `validationErrors`, `operation` and, on
 *   a rate limit (429: 60 calls a minute, 5,000 a day per organisation),
 *   `retryAfterSeconds` and `rateLimitProblem`, after reporting the class
 *   through `trackBondFailure`. It is deliberately NOT tagged with
 *   `statusCode` / `errorKey`, so the API middleware returns its generic
 *   500. Nothing is retried automatically: a timed-out `createInvoice()` may
 *   still have created the invoice, so check `listInvoices({ contactId })`
 *   before creating it again.
 * - **`verifyWebhookSignature(rawBody, signatureHeader, webhookKey?)`**
 *   checks `x-xero-signature` (base64 HMAC-SHA256 of the raw body under
 *   `XERO_WEBHOOK_KEY`) with `timingSafeEqual`. It returns `false` for any
 *   bad delivery and throws only for server mistakes (no key, a parsed
 *   body). Answer `200` for valid and `401` for invalid deliveries, both with
 *   an empty body, or Xero will not enable the webhook.
 *
 * @module
 */

export * from './browser-guard.js'
export type { XeroAccessTokenSource, XeroCredentials, XeroRequest, XeroResponse } from './client.js'
export { XERO_DEFAULT_BASE_URL, XERO_TIMEOUT_MS, XeroApiError, xeroRequest } from './client.js'
export { XERO_CONTACT_SEARCH_MAX_PAGES } from './contacts.js'
export * from './provider.js'
export * from './secrets.js'
export * from './types.js'
export * from './webhook.js'
