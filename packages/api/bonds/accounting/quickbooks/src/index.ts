/**
 * QuickBooks Online accounting provider for molecule.dev.
 *
 * @see https://developer.intuit.com/app/developer/qbo/docs/api/accounting/all-entities/invoice
 *
 * @example
 * ```typescript
 * import { createInvoice, listAccounts, setProvider, upsertContact } from '@molecule/api-accounting'
 * import { provider } from '@molecule/api-accounting-quickbooks'
 *
 * setProvider(provider) // reads QUICKBOOKS_ACCESS_TOKEN and QUICKBOOKS_REALM_ID
 *
 * const contact = await upsertContact({ name: 'Ada Lovelace Ltd', email: 'billing@ada.example' })
 * const accounts = await listAccounts()
 * const sales = accounts.find((a) => a.type === 'Income' && a.status === 'ACTIVE')
 * if (!sales) throw new Error('QuickBooks has no active Income account')
 *
 * await createInvoice({
 *   type: 'receivable',
 *   contactId: contact.id,
 *   lineItems: [{ description: 'Pro plan', quantity: 1, unitAmount: 49.95, accountCode: sales.code }],
 *   dueDate: '2026-12-31',
 *   status: 'authorised',
 * })
 * ```
 *
 * @example
 * ```typescript
 * // Custom token provider, error handling, and webhook verification:
 * import { createInvoice, listAccounts, setProvider, upsertContact } from '@molecule/api-accounting'
 * import { createProvider, provider, verifyWebhookSignature } from '@molecule/api-accounting-quickbooks'
 *
 * // Bond QuickBooks once at startup (reads QUICKBOOKS_ACCESS_TOKEN / QUICKBOOKS_REALM_ID on each call).
 * setProvider(provider)
 * // …or, when your app refreshes QuickBooks tokens itself (they expire after one hour):
 * // setProvider(createProvider({ accessToken: () => tokenStore.currentAccessToken() }))
 *
 * // After checkout: book the sale. Wrap it so a QuickBooks outage never
 * // fails the checkout itself.
 * try {
 *   // A customer by default; pass isSupplier: true for a vendor (bills).
 *   const contact = await upsertContact({ name: 'Ada Lovelace Ltd', email: 'billing@ada.example' })
 *   // contact.id is 'customer:58' — store it and pass it on later calls.
 *
 *   // Every line names the account it posts to, by the code listAccounts()
 *   // returns. Let an admin pick the Income account once and store its code;
 *   // the first active one stands in for that choice here.
 *   const accounts = await listAccounts()
 *   const sales = accounts.find((a) => a.type === 'Income' && a.status === 'ACTIVE')
 *   if (!sales) throw new Error('QuickBooks has no active Income account')
 *
 *   await createInvoice({
 *     type: 'receivable',
 *     contactId: contact.id,
 *     lineItems: [{ description: 'Pro plan', quantity: 1, unitAmount: 49.95, accountCode: sales.code }],
 *     dueDate: '2026-12-31',
 *     reference: 'order_1234',
 *     status: 'authorised', // QuickBooks has no drafts: 'draft' throws
 *   })
 * } catch (error) {
 *   console.error('QuickBooks sync failed; retry later', error)
 * }
 *
 * // Webhook route: verify the RAW body, then answer 200 (valid) or 401 (invalid).
 * // app.post('/webhooks/quickbooks', express.raw({ type: 'application/json' }), (req, res) => {
 * const rawBody = '{"eventNotifications":[]}'
 * const valid = verifyWebhookSignature(rawBody, 'value of req.headers["intuit-signature"]')
 * if (!valid) {
 *   // res.status(401).end(); return
 * }
 * // res.status(200).end(); then re-read what changed with getInvoice() / getContact()
 * ```
 * @remarks
 * - **Zero dependencies — talks to the QuickBooks Online Accounting API v3
 *   with the runtime's global `fetch`**
 *   (`https://quickbooks.api.intuit.com/v3/company/{realmId}`, or
 *   `https://sandbox-quickbooks.api.intuit.com/…` with
 *   `QUICKBOOKS_SANDBOX=true`; `minorversion=75`; 15 s timeout;
 *   `redirect: 'error'` so the bearer token is never replayed to another
 *   host), and verifies webhooks with `node:crypto`.
 * - **Configuration is lazy and env-driven**: `QUICKBOOKS_ACCESS_TOKEN`,
 *   `QUICKBOOKS_REALM_ID` and the optional `QUICKBOOKS_SANDBOX` /
 *   `QUICKBOOKS_BASE_URL` are read on EACH call — never at import time. A
 *   missing token or realm id throws a tagged config-missing error (clean
 *   503 / `config.notConfigured`) naming the key. The realm id must be the
 *   company's numeric id; `QUICKBOOKS_SANDBOX` must be `true` or `false`
 *   (or `1`/`0`, `yes`/`no`). Anything else throws before calling Intuit.
 * - **QuickBooks access tokens expire one hour after they are issued.** This
 *   bond never refreshes them: keep `QUICKBOOKS_ACCESS_TOKEN` current, or
 *   pass `createProvider({ accessToken: () => currentToken })` reading the
 *   token your OAuth refresh stores. An expired token fails with status 401
 *   and a message saying so. The token needs the
 *   `com.intuit.quickbooks.accounting` scope.
 * - **Ids name the record kind**, because QuickBooks numbers each kind
 *   separately: contacts are `'customer:58'` or `'vendor:12'`, invoices
 *   `'invoice:129'` (sales) or `'bill:57'` (purchases). `getContact()` /
 *   `getInvoice()` resolve `null` for a missing or deleted record and for
 *   anything else (a bare `'58'`, an email, an invoice number).
 * - **`upsertContact()` writes a customer unless `isSupplier: true`** (then
 *   a vendor); both flags at once throw, since QuickBooks keeps display
 *   names unique across customers, vendors and employees. With an `id` it
 *   updates that record (sparse, re-reading once if another write changed
 *   it meanwhile). Without one it updates the active record in that list
 *   with the same display name (ignoring case) or creates one; a name taken
 *   in the other list or by an employee throws `QuickBooksApiError` with
 *   `code` `'6240'`. Only `name`, `email` and `taxNumber` are written.
 *   `taxNumber` is never read back: QuickBooks masks tax ids in responses.
 * - **QuickBooks has no draft invoices.** `createInvoice()` with no status
 *   or `status: 'authorised'` creates an open invoice (or bill) that is in
 *   the books at once; `status: 'draft'` throws a `TypeError` — keep drafts
 *   in your app until they are final. A `'receivable'` invoice needs a
 *   `customer:` contact id and becomes a QuickBooks Invoice; a `'payable'`
 *   one needs a `vendor:` id and becomes a Bill.
 * - **Every line needs an `accountCode`: an account `code` from
 *   `listAccounts()`** (QuickBooks' account id). On a sales invoice it is
 *   an Income account and the line posts through the active Service (else
 *   Non-inventory) product that sells into it, lowest id first — QuickBooks
 *   ignores the amount of a line without a product. If no such product
 *   exists the call throws a `TypeError` saying to create one; inventory
 *   products are never used. Sales lines read back with the account
 *   QuickBooks reports for them (`ItemAccountRef`), when it reports one. A
 *   bill line posts straight to its account and reads back as quantity `1`
 *   at the line amount.
 * - **Amounts are before tax.** Each line's amount is
 *   `quantity × unitAmount` rounded to cents, and every invoice is sent with
 *   `GlobalTaxCalculation: 'TaxExcluded'`. `taxType` is the QuickBooks tax
 *   code (`'TAX'` / `'NON'` in the US; the tax code id elsewhere). Totals
 *   (`totalTax`, `total`, `amountDue`) are QuickBooks' own; `subtotal` is
 *   `total − totalTax` and is left out when QuickBooks reports no tax detail.
 * - **`reference`** becomes the "message on invoice" (`CustomerMemo`) of a
 *   sales invoice, which QuickBooks numbers itself (`DocNumber:
 *   'AUTO_GENERATE'`), and the bill number (`DocNumber`, at most 21
 *   characters) of a bill. Input is validated before calling QuickBooks:
 *   a wrong-kind `contactId`, an empty `lineItems`, a missing
 *   `accountCode`, a non-`YYYY-MM-DD` `dueDate` or `'authorized'`
 *   (American spelling) throws a `TypeError` naming the fix.
 * - **Status is derived from the balance**: a balance above zero is
 *   `'authorised'` (awaiting payment, partly paid included), a zero total is
 *   `'voided'` (QuickBooks voids an invoice by zeroing it, so any zero-total
 *   invoice reads as voided), anything else `'paid'`. `'draft'` and
 *   `'submitted'` never occur, and `listInvoices()` filtered on them returns
 *   `[]`.
 * - **`listInvoices()` returns 100 per page, with lines**; stop at the first
 *   empty page. A `customer:` `contactId` lists that customer's invoices, a
 *   `vendor:` one that vendor's bills; without one, every invoice comes
 *   first, then every bill (one extra count query per page, and the page
 *   where invoices run out may be short).
 * - **`listAccounts()` lists active and inactive accounts**: `code` equals
 *   `id` (QuickBooks' account id — not the optional account number),
 *   `type` is QuickBooks' account type as it reports it (`'Income'`,
 *   `'Expense'`, `'Bank'`, `'Cost of Goods Sold'`, …) and `status` is
 *   `'ACTIVE'` or `'INACTIVE'`.
 * - **Query values are escaped, never trusted**: names go into QuickBooks'
 *   SQL-like query language only through `quoteQueryLiteral()` (backslash
 *   and quote escaped; control characters refused) and ids only as checked
 *   digit strings, so caller text can never add a clause.
 * - **Failures throw `QuickBooksApiError`** — non-2xx, network failure,
 *   timeout, or an unreadable body — carrying `status`, QuickBooks' fault
 *   `type` (`ValidationFault`, `AUTHENTICATION`, …), its `errors` (each with
 *   `code`, `message`, `detail`), the first error `code`, `intuitTid` (quote
 *   it to Intuit support), `retryAfterSeconds` when sent, and `operation`,
 *   after reporting the class through `trackBondFailure`. It is deliberately
 *   NOT tagged with `statusCode` / `errorKey`, so the API middleware returns
 *   its generic 500. Nothing else is retried automatically: a timed-out
 *   `createInvoice()` may still have created the invoice, so check
 *   `listInvoices({ contactId })` before creating it again.
 * - **`verifyWebhookSignature(rawBody, signatureHeader, verifierToken?)`**
 *   checks `intuit-signature` (base64 HMAC-SHA256 of the raw body under
 *   `QUICKBOOKS_VERIFIER_TOKEN`) with `timingSafeEqual`. It returns `false`
 *   for any bad delivery and throws only for server mistakes (no token, a
 *   parsed body).
 *
 * @module
 */

export { QUICKBOOKS_ACCOUNT_MAX_PAGES } from './accounts.js'
export * from './browser-guard.js'
export type {
  QuickBooksAccessTokenSource,
  QuickBooksCredentials,
  QuickBooksFaultError,
  QuickBooksRequest,
  QuickBooksResponse,
} from './client.js'
export {
  QUICKBOOKS_DUPLICATE_NAME_CODE,
  QUICKBOOKS_MINOR_VERSION,
  QUICKBOOKS_OBJECT_NOT_FOUND_CODE,
  QUICKBOOKS_PRODUCTION_BASE_URL,
  QUICKBOOKS_SANDBOX_BASE_URL,
  QUICKBOOKS_STALE_OBJECT_CODE,
  QUICKBOOKS_TIMEOUT_MS,
  QuickBooksApiError,
  quickBooksRequest,
} from './client.js'
export { QUICKBOOKS_INVOICE_PAGE_SIZE } from './invoices.js'
export { QUICKBOOKS_ITEM_MAX_PAGES } from './items.js'
export * from './provider.js'
export { QUICKBOOKS_MAX_RESULTS, quoteQueryLiteral } from './query.js'
export * from './secrets.js'
export * from './types.js'
export * from './webhook.js'
