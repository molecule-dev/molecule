/**
 * Type definitions for the accounting core interface.
 *
 * @module
 */

/**
 * Which side of the ledger an invoice is on: `'receivable'` is a sales
 * invoice you send a customer (money in); `'payable'` is a bill a supplier
 * sent you (money out).
 */
export type AccountingInvoiceType = 'receivable' | 'payable'

/**
 * Where an invoice is in its life cycle. Spelled the British way, as Xero
 * does: `'authorised'`, never `'authorized'`.
 *
 * - `'draft'` — editable, not yet in the books.
 * - `'submitted'` — waiting for approval.
 * - `'authorised'` — approved and in the books; awaiting payment.
 * - `'paid'` — fully paid.
 * - `'voided'` — cancelled (Xero's deleted drafts read as `'voided'` too).
 */
export type AccountingInvoiceStatus = 'draft' | 'submitted' | 'authorised' | 'paid' | 'voided'

/**
 * A contact (a customer or a supplier) in the accounting system.
 */
export interface AccountingContact {
  /**
   * The accounting system's own id (Xero: the `ContactID`, a GUID). Assigned
   * by the provider — store it next to your customer to invoice them later.
   */
  id: string
  /**
   * The contact's full name or organisation name. Xero requires it and keeps
   * it unique among active contacts, so it is the key `upsertContact()`
   * matches on when no `id` is passed.
   */
  name: string
  /** Email address invoices are sent to. */
  email?: string
  /**
   * Tax registration number (VAT number, ABN, GST number, EIN — whichever
   * the organisation's country uses).
   */
  taxNumber?: string
  /**
   * Whether the contact has sales invoices. Xero sets it from the contact's
   * invoices and ignores it on write.
   */
  isCustomer?: boolean
  /**
   * Whether the contact has bills. Xero sets it from the contact's invoices
   * and ignores it on write.
   */
  isSupplier?: boolean
}

/**
 * The fields `upsertContact()` writes. With `id`, that contact is updated;
 * without one, the provider matches an existing contact by its natural key
 * (Xero: `name`) or creates a new one.
 */
export type AccountingContactInput = Omit<AccountingContact, 'id'> & { id?: string }

/**
 * One line of an invoice.
 */
export interface AccountingLineItem {
  /** What the line is for; shown on the invoice. Required, non-empty. */
  description: string
  /** How many units (decimals allowed, e.g. `1.5` hours). */
  quantity: number
  /**
   * Price of ONE unit in currency units (e.g. `49.95`), never cents, and
   * EXCLUSIVE of tax — tax is added on top according to `taxType`.
   */
  unitAmount: number
  /**
   * Code of the chart-of-accounts account the line posts to (e.g. Xero's
   * default `'200'` Sales or `'400'` Advertising). Read the codes with
   * `listAccounts()`; an authorised invoice needs one on every line.
   */
  accountCode?: string
  /**
   * The provider's tax rate code (Xero: e.g. `'OUTPUT2'`, `'INPUT2'`,
   * `'NONE'`, `'TAX001'` — region-specific). Omitted = the account's default.
   */
  taxType?: string
}

/**
 * An invoice (a sales invoice or a bill) in the accounting system.
 */
export interface AccountingInvoice {
  /** The accounting system's own id (Xero: the `InvoiceID`, a GUID). */
  id: string
  /** The human-facing invoice number (Xero: e.g. `'INV-0042'`), when it has one. */
  invoiceNumber?: string
  /** Sales invoice (`'receivable'`) or bill (`'payable'`). */
  type: AccountingInvoiceType
  /** Where the invoice is in its life cycle. */
  status: AccountingInvoiceStatus
  /** Id of the contact the invoice is for (`AccountingContact.id`). */
  contactId: string
  /** The contact's name, when the provider reports it with the invoice. */
  contactName?: string
  /** ISO 4217 currency code (e.g. `'USD'`). */
  currencyCode?: string
  /** Date the invoice was issued, as `YYYY-MM-DD`. */
  issueDate?: string
  /** Date payment is due, as `YYYY-MM-DD`. */
  dueDate?: string
  /** Sum of the lines before tax, in currency units. */
  subtotal?: number
  /** Total tax, in currency units. */
  totalTax?: number
  /** `subtotal + totalTax`, in currency units. */
  total?: number
  /** What is still to be paid, in currency units (`0` once paid). */
  amountDue?: number
  /** The invoice's lines, in order. */
  lineItems: AccountingLineItem[]
}

/**
 * The fields `createInvoice()` writes.
 */
export interface AccountingInvoiceInput {
  /** Sales invoice (`'receivable'`) or bill (`'payable'`). */
  type: AccountingInvoiceType
  /** Id of an existing contact (`AccountingContact.id` from `upsertContact()`). */
  contactId: string
  /** The invoice's lines; at least one. */
  lineItems: AccountingLineItem[]
  /** Payment due date as `YYYY-MM-DD` (e.g. `'2026-12-31'`). */
  dueDate?: string
  /** ISO 4217 currency code; omitted = the organisation's base currency. */
  currencyCode?: string
  /**
   * Your own reference — an order id, a PO number — shown on the invoice
   * (Xero bills: the supplier's invoice number).
   */
  reference?: string
  /**
   * `'draft'` (the default) keeps it editable; `'authorised'` approves it
   * into the books at once.
   */
  status?: 'draft' | 'authorised'
}

/**
 * Filters and paging for `listInvoices()`.
 */
export interface AccountingListInvoicesOptions {
  /**
   * Only invoices with this status: one of `'draft'`, `'submitted'`,
   * `'authorised'`, `'paid'`, `'voided'` (an `AccountingInvoiceStatus`).
   */
  status?: string
  /** Only invoices for this contact (`AccountingContact.id`). */
  contactId?: string
  /** 1-based page number (default `1`). An empty array means past the last page. */
  page?: number
}

/**
 * An account in the organisation's chart of accounts.
 */
export interface AccountingAccount {
  /** The accounting system's own id (Xero: the `AccountID`, a GUID). */
  id: string
  /**
   * The code line items reference as `accountCode` (e.g. `'200'`). Empty
   * string for an account without one (Xero bank accounts may have none).
   */
  code: string
  /** The account's name (e.g. `'Sales'`). */
  name: string
  /** The provider's account type, as it reports it (Xero: e.g. `'REVENUE'`, `'EXPENSE'`, `'BANK'`). */
  type: string
  /** The provider's account status, as it reports it (Xero: `'ACTIVE'` or `'ARCHIVED'`). */
  status?: string
}

/**
 * Accounting provider interface. Each bond (Xero, …) implements it against
 * its vendor's API.
 *
 * Every method throws only when the accounting system gave no answer
 * (provider not configured, unreachable, rate limited, or rejected the
 * request) or the input is invalid. A record that does not exist is `null`
 * from the getters — never an error.
 */
export interface AccountingProvider {
  /** The provider's name (e.g. `'xero'`). */
  readonly name: string

  /**
   * Updates the contact with `contact.id`; without an id, updates the
   * contact matching the provider's natural key (Xero: the name) or creates
   * one. Writes only the fields present. Safe to call repeatedly.
   *
   * @throws {TypeError} When `name` is empty or `id` is not a provider id.
   * @throws {Error} When the accounting system rejected the write.
   */
  upsertContact(contact: AccountingContactInput): Promise<AccountingContact>

  /**
   * Reads a contact by its id.
   *
   * @returns The contact, or `null` when no contact has that id.
   */
  getContact(id: string): Promise<AccountingContact | null>

  /**
   * Creates an invoice (or bill) for an existing contact, as a draft unless
   * `status: 'authorised'`.
   *
   * @throws {TypeError} When the input is invalid (no lines, a bad date, …).
   * @throws {Error} When the accounting system rejected the invoice.
   */
  createInvoice(input: AccountingInvoiceInput): Promise<AccountingInvoice>

  /**
   * Reads an invoice by its id, with its line items.
   *
   * @returns The invoice, or `null` when no invoice has that id.
   */
  getInvoice(id: string): Promise<AccountingInvoice | null>

  /**
   * Lists invoices one page at a time, with their line items, optionally
   * filtered by status and contact.
   *
   * @throws {TypeError} When `status`, `contactId` or `page` is invalid.
   */
  listInvoices(options?: AccountingListInvoicesOptions): Promise<AccountingInvoice[]>

  /**
   * Lists the organisation's chart of accounts — the codes line items post to.
   */
  listAccounts(): Promise<AccountingAccount[]>
}
