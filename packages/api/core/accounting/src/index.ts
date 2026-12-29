/**
 * Accounting core interface for molecule.dev.
 *
 * Defines the standard interface for accounting providers (Xero, …):
 * contacts (customers and suppliers), invoices (sales invoices and bills)
 * and the chart of accounts. Push your sales into the books as invoices,
 * record supplier bills, and read back what is still owed. Bond a concrete
 * provider such as `@molecule/api-accounting-xero` with `setProvider()`.
 *
 * @example
 * ```typescript
 * import { createInvoice, getInvoice, listAccounts, setProvider, upsertContact } from '@molecule/api-accounting'
 * import { provider } from '@molecule/api-accounting-xero'
 *
 * setProvider(provider)
 *
 * const contact = await upsertContact({ name: 'Ada Lovelace Ltd', email: 'billing@ada.example' })
 * const accounts = await listAccounts()
 * const sales = accounts.find((a) => a.type === 'REVENUE' && a.status === 'ACTIVE')
 *
 * const invoice = await createInvoice({
 *   type: 'receivable',
 *   contactId: contact.id,
 *   lineItems: [{ description: 'Pro plan', quantity: 1, unitAmount: 49.95, accountCode: sales?.code }],
 *   dueDate: '2026-12-31',
 *   currencyCode: 'USD',
 *   status: 'authorised',
 * })
 * const stored = await getInvoice(invoice.id)
 * console.log(stored?.total, stored?.amountDue)
 * ```
 *
 * @example
 * ```typescript
 * // Full invoice creation, lookup, and open-invoice pagination:
 * import {
 *   createInvoice,
 *   getInvoice,
 *   listAccounts,
 *   listInvoices,
 *   setProvider,
 *   upsertContact,
 * } from '@molecule/api-accounting'
 * import { provider } from '@molecule/api-accounting-xero'
 *
 * // Bond a provider once at startup.
 * setProvider(provider)
 *
 * // Create or update the customer. Without an id, Xero matches on the name;
 * // store contact.id next to your customer and pass it on later calls.
 * const contact = await upsertContact({
 *   name: 'Ada Lovelace Ltd',
 *   email: 'billing@ada.example',
 * })
 *
 * // Pick the revenue account lines post to (codes differ per organisation).
 * const accounts = await listAccounts()
 * const sales = accounts.find((a) => a.type === 'REVENUE' && a.status === 'ACTIVE')
 *
 * // Amounts are decimal currency units, before tax; dates are YYYY-MM-DD.
 * const invoice = await createInvoice({
 *   type: 'receivable',
 *   contactId: contact.id,
 *   lineItems: [
 *     { description: 'Pro plan — December', quantity: 1, unitAmount: 49.95, accountCode: sales?.code },
 *   ],
 *   dueDate: '2026-12-31',
 *   currencyCode: 'USD',
 *   reference: 'order_1234',
 *   status: 'authorised', // British spelling; omit for a draft
 * })
 *
 * // A missing record is null, not an error.
 * const stored = await getInvoice(invoice.id)
 * console.log(stored?.total, stored?.amountDue)
 *
 * // Page through what this customer still owes.
 * for (let page = 1; ; page++) {
 *   const open = await listInvoices({ status: 'authorised', contactId: contact.id, page })
 *   if (open.length === 0) break
 *   for (const due of open) console.log(due.invoiceNumber, due.amountDue, due.dueDate)
 * }
 * ```
 * @remarks
 * - **SERVER-ONLY.** The provider authenticates with a secret token to the
 *   organisation's books; call it from your API, never from client code,
 *   and never let a client pick a contact or invoice id it does not own.
 * - **Money is decimal currency units, never cents** (`49.95`, not `4995`),
 *   and `unitAmount` is EXCLUSIVE of tax: the provider adds tax per line
 *   from `taxType` (or the account's default) and reports `subtotal`,
 *   `totalTax`, `total` and `amountDue`. Never compute totals yourself.
 * - **Dates are `YYYY-MM-DD`** calendar dates (`'2026-12-31'`), never a
 *   `Date` object or a timestamp.
 * - **Statuses use Xero's British spelling: `'authorised'`.**
 *   `createInvoice()` makes a `'draft'` unless you pass
 *   `status: 'authorised'`; an authorised invoice is in the books and
 *   usually needs an `accountCode` on every line — read the codes with
 *   `listAccounts()` instead of guessing them.
 * - **`upsertContact()`** updates the contact with `id`; without one it
 *   matches the provider's natural key (Xero: the contact name, unique per
 *   organisation) or creates the contact, so repeated calls never duplicate
 *   it. Only the fields present are written. `isCustomer` / `isSupplier` are
 *   read-only on providers that derive them from invoices (Xero).
 * - **Not found is `null`, failure throws.** `getContact()` and
 *   `getInvoice()` resolve `null` for a missing record (or an id that is not
 *   the provider's id format); everything throws when the provider gives no
 *   answer (not configured, unreachable, rate limited, rejected) or the
 *   input is invalid. Book-keeping is usually a side effect: catch and log it
 *   so an accounting outage never fails your checkout, and retry it later.
 * - **Ids are the provider's strings.** Store `contact.id` / `invoice.id`
 *   when you create the record; never pass a name, email or invoice number
 *   where an id is expected.
 * - **`listInvoices()` pages by number** (Xero: 100 per page, with line
 *   items). Stop at the first empty page. `status` takes the same values as
 *   `AccountingInvoice.status`.
 *
 * @module
 */

export * from './browser-guard.js'
export * from './provider.js'
export * from './types.js'
