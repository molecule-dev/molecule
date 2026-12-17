/**
 * QuickBooks invoices and bills: `createInvoice()`, `getInvoice()` and
 * `listInvoices()`.
 *
 * A receivable invoice is a QuickBooks Invoice (for a customer); a payable
 * one is a Bill (from a vendor). They are numbered separately, so the bond's
 * ids name the entity: `'invoice:129'`, `'bill:57'`.
 *
 * @see https://developer.intuit.com/app/developer/qbo/docs/api/accounting/all-entities/invoice
 * @see https://developer.intuit.com/app/developer/qbo/docs/api/accounting/all-entities/bill
 *
 * @module
 */

import type {
  AccountingInvoice,
  AccountingInvoiceInput,
  AccountingInvoiceStatus,
  AccountingInvoiceType,
  AccountingLineItem,
  AccountingListInvoicesOptions,
} from '@molecule/api-accounting'

import {
  entityOf,
  hasFaultCode,
  invalidResponse,
  queryCount,
  queryRows,
  QUICKBOOKS_OBJECT_NOT_FOUND_CODE,
  type QuickBooksCredentials,
  quickBooksHttpError,
  quickBooksRequest,
  type QuickBooksResponse,
} from './client.js'
import { salesItemsFor } from './items.js'
import { quoteQueryLiteral } from './query.js'
import {
  isCalendarDate,
  isQuickBooksId,
  isRecord,
  numberOf,
  parseTypedId,
  refValueOf,
  roundToCents,
  stringOf,
  typedId,
} from './values.js'

/** How many invoices `listInvoices()` returns per page. */
export const QUICKBOOKS_INVOICE_PAGE_SIZE = 100

/** The highest page `listInvoices()` accepts (100 million invoices). */
const MAX_PAGE = 1_000_000

/** The longest line description QuickBooks stores. */
const MAX_DESCRIPTION_LENGTH = 4000

/** The longest bill number (`DocNumber`) QuickBooks stores. */
const MAX_BILL_NUMBER_LENGTH = 21

/** The longest customer message (`CustomerMemo`) QuickBooks stores. */
const MAX_CUSTOMER_MEMO_LENGTH = 1000

/** The invoice kinds: which QuickBooks entity an invoice is. */
type InvoiceKind = 'invoice' | 'bill'

/** The invoice kinds, for id parsing. */
const INVOICE_KINDS: readonly InvoiceKind[] = ['invoice', 'bill']

/** How each invoice kind maps onto QuickBooks. */
const INVOICE_ENTITIES = {
  invoice: {
    entity: 'Invoice',
    path: '/invoice',
    type: 'receivable',
    contactKind: 'customer',
    contactRef: 'CustomerRef',
    accountKind: 'Income',
  },
  bill: {
    entity: 'Bill',
    path: '/bill',
    type: 'payable',
    contactKind: 'vendor',
    contactRef: 'VendorRef',
    accountKind: 'Expense',
  },
} as const satisfies Record<
  InvoiceKind,
  {
    entity: 'Invoice' | 'Bill'
    path: string
    type: AccountingInvoiceType
    contactKind: 'customer' | 'vendor'
    contactRef: string
    accountKind: string
  }
>

/** The invoice kind for each core invoice type. */
const KIND_OF_TYPE = new Map<unknown, InvoiceKind>([
  ['receivable', 'invoice'],
  ['payable', 'bill'],
])

/**
 * The `where` conditions for each status `listInvoices()` filters on —
 * the same rules `statusOf()` reads a record with. `null`: QuickBooks has no
 * record in that status (no drafts, no approval step), so the answer is
 * always empty.
 */
const STATUS_CONDITIONS = new Map<string, readonly string[] | null>([
  ['draft', null],
  ['submitted', null],
  ['authorised', ["Balance > '0'"]],
  ['paid', ["Balance = '0'", "TotalAmt > '0'"]],
  ['voided', ["TotalAmt = '0'"]],
])

/** The statuses `listInvoices()` accepts, quoted for error messages. */
const STATUS_LIST = "'draft', 'submitted', 'authorised', 'paid' or 'voided'"

/**
 * Explains a status that is not one of the core's, calling out the American
 * spelling of `'authorised'`.
 * @param where - The call and option, for the message (e.g. `'listInvoices status'`).
 * @param status - The rejected value.
 * @param allowed - The allowed values, quoted.
 * @returns The error to throw.
 */
const badStatus = (where: string, status: unknown, allowed: string): TypeError =>
  new TypeError(
    `${where} must be ${allowed}, got ${JSON.stringify(status)}` +
      (typeof status === 'string' && /authori[sz]ed/i.test(status)
        ? " — spelled 'authorised', the British way, as @molecule/api-accounting spells it"
        : ''),
  )

/**
 * Reads where an invoice is in its life cycle. QuickBooks has no draft or
 * approval states and no void flag: an invoice with a balance is awaiting
 * payment, a voided one has its total zeroed, and the rest are paid.
 * @param total - `TotalAmt`.
 * @param balance - `Balance`, the amount still due.
 * @returns The core status.
 */
const statusOf = (total: number, balance: number): AccountingInvoiceStatus =>
  balance > 0 ? 'authorised' : total === 0 ? 'voided' : 'paid'

/**
 * Maps one QuickBooks line to the core shape.
 * @param raw - One entry of the record's `Line` array.
 * @returns The line; `null` for a subtotal line (not a line of its own);
 *   `undefined` when the entry is unreadable.
 */
const toLineItem = (raw: unknown): AccountingLineItem | null | undefined => {
  if (!isRecord(raw)) return undefined
  const detailType = stringOf(raw, 'DetailType')
  if (detailType === 'SubTotalLineDetail') return null
  const description = typeof raw.Description === 'string' ? raw.Description : ''
  const amount = numberOf(raw, 'Amount')
  const detail = detailType ? raw[detailType] : undefined
  const taxType = refValueOf(detail, 'TaxCodeRef')
  const tax = taxType ? { taxType } : {}

  switch (detailType) {
    case 'SalesItemLineDetail':
    case 'ItemBasedExpenseLineDetail': {
      const quantity = numberOf(detail, 'Qty')
      const unitAmount = numberOf(detail, 'UnitPrice')
      // The account the product line posted to, which QuickBooks reports read-only.
      const accountCode = refValueOf(detail, 'ItemAccountRef')
      const account = accountCode ? { accountCode } : {}
      return quantity !== undefined && unitAmount !== undefined
        ? { description, quantity, unitAmount, ...account, ...tax }
        : { description, quantity: 1, unitAmount: amount ?? 0, ...account, ...tax }
    }
    case 'AccountBasedExpenseLineDetail': {
      const accountCode = refValueOf(detail, 'AccountRef')
      return {
        description,
        quantity: 1,
        unitAmount: amount ?? 0,
        ...(accountCode ? { accountCode } : {}),
        ...tax,
      }
    }
    case 'DescriptionOnly':
      return { description, quantity: 0, unitAmount: 0 }
    case 'DiscountLineDetail':
      // QuickBooks stores a discount as a positive amount taken off.
      return { description, quantity: 1, unitAmount: -(amount ?? 0) }
    default:
      return { description, quantity: 1, unitAmount: amount ?? 0 }
  }
}

/**
 * Maps a QuickBooks Invoice or Bill to the core shape.
 * @param kind - Which entity the record is.
 * @param raw - The Invoice or Bill object.
 * @returns The invoice, or `undefined` when the record lacks an id, a
 *   contact, its totals, or readable lines.
 */
const toInvoice = (kind: InvoiceKind, raw: unknown): AccountingInvoice | undefined => {
  if (!isRecord(raw)) return undefined
  const { type, contactKind, contactRef } = INVOICE_ENTITIES[kind]
  const id = stringOf(raw, 'Id')
  const contactId = refValueOf(raw, contactRef)
  const total = numberOf(raw, 'TotalAmt')
  const amountDue = numberOf(raw, 'Balance')
  const rawLines = raw.Line ?? []
  if (!id || !contactId || total === undefined || amountDue === undefined) return undefined
  if (!Array.isArray(rawLines)) return undefined
  const lineItems: AccountingLineItem[] = []
  for (const rawLine of rawLines) {
    const line = toLineItem(rawLine)
    if (line === undefined) return undefined
    if (line) lineItems.push(line)
  }

  const invoiceNumber = stringOf(raw, 'DocNumber')
  const contactName = isRecord(raw[contactRef]) ? stringOf(raw[contactRef], 'name') : undefined
  const currencyCode = refValueOf(raw, 'CurrencyRef')
  const issueDate = isCalendarDate(raw.TxnDate) ? raw.TxnDate : undefined
  const dueDate = isCalendarDate(raw.DueDate) ? raw.DueDate : undefined
  const totalTax = numberOf(raw.TxnTaxDetail, 'TotalTax')
  return {
    id: typedId(kind, id),
    ...(invoiceNumber ? { invoiceNumber } : {}),
    type,
    status: statusOf(total, amountDue),
    contactId: typedId(contactKind, contactId),
    ...(contactName ? { contactName } : {}),
    ...(currencyCode ? { currencyCode } : {}),
    ...(issueDate ? { issueDate } : {}),
    ...(dueDate ? { dueDate } : {}),
    ...(totalTax === undefined ? {} : { subtotal: roundToCents(total - totalTax), totalTax }),
    total,
    amountDue,
    lineItems,
  }
}

/**
 * Reads the invoice a read or write returned.
 * @param operation - The provider operation, for errors.
 * @param kind - Which entity the record is.
 * @param response - The response holding the record.
 * @returns The invoice.
 * @throws {QuickBooksApiError} When the body does not hold a readable record.
 */
const invoiceOf = (
  operation: string,
  kind: InvoiceKind,
  response: QuickBooksResponse,
): AccountingInvoice => {
  const { entity } = INVOICE_ENTITIES[kind]
  const invoice = toInvoice(kind, entityOf(operation, response, entity))
  if (!invoice) throw invalidResponse(operation, response, `a readable ${entity}`)
  return invoice
}

/** One validated `createInvoice()` line. */
interface ValidLine {
  /** What the line is for. */
  description: string
  /** How many units. */
  quantity: number
  /** Price of one unit, before tax. */
  unitAmount: number
  /** The QuickBooks account id the line posts to. */
  accountCode: string
  /** The QuickBooks tax code id, when given. */
  taxType: string | undefined
}

/**
 * Validates one line of `createInvoice()` input.
 * @param line - The caller's line.
 * @param index - The line's position, for messages.
 * @param kind - The entity being created, for messages.
 * @returns The validated line.
 * @throws {TypeError} When the line has no description, a non-numeric
 *   quantity or price, or no QuickBooks account id.
 */
const validLine = (line: unknown, index: number, kind: InvoiceKind): ValidLine => {
  const where = `createInvoice lineItems[${index}]`
  if (!isRecord(line)) {
    throw new TypeError(`${where} must be { description, quantity, unitAmount, accountCode }`)
  }
  if (typeof line.description !== 'string' || line.description.trim() === '') {
    throw new TypeError(`${where}.description must be a non-empty string`)
  }
  if (line.description.length > MAX_DESCRIPTION_LENGTH) {
    throw new TypeError(
      `${where}.description is at most ${MAX_DESCRIPTION_LENGTH} characters in QuickBooks`,
    )
  }
  const { quantity, unitAmount } = line
  if (typeof quantity !== 'number' || !Number.isFinite(quantity)) {
    throw new TypeError(`${where}.quantity must be a finite number`)
  }
  if (typeof unitAmount !== 'number' || !Number.isFinite(unitAmount)) {
    throw new TypeError(
      `${where}.unitAmount must be a finite number in currency units before tax (49.95, not cents)`,
    )
  }
  const { accountKind } = INVOICE_ENTITIES[kind]
  if (!isQuickBooksId(line.accountCode)) {
    throw new TypeError(
      `${where}.accountCode must be the id of the QuickBooks ${accountKind} account the line posts to — ` +
        `QuickBooks puts every ${kind} straight into the books, so each line needs one. Read it from ` +
        `listAccounts(): the code of an account with type '${accountKind}' and status 'ACTIVE'` +
        (line.accountCode === undefined ? '' : `, got ${JSON.stringify(line.accountCode)}`),
    )
  }
  if (line.taxType !== undefined && (typeof line.taxType !== 'string' || line.taxType === '')) {
    throw new TypeError(`${where}.taxType must be a non-empty QuickBooks tax code when present`)
  }
  return {
    description: line.description,
    quantity,
    unitAmount,
    accountCode: line.accountCode,
    taxType: line.taxType,
  }
}

/** A validated `createInvoice()` call. */
interface InvoiceWrite {
  /** Invoice or bill. */
  kind: InvoiceKind
  /** The QuickBooks `Id` of the customer or vendor. */
  contactId: string
  /** The validated lines. */
  lines: ValidLine[]
  /** The fields besides the contact and lines. */
  fields: Record<string, unknown>
}

/**
 * Validates `createInvoice()` input.
 * @param input - The caller's input.
 * @returns The validated invoice.
 * @throws {TypeError} When any field is invalid.
 */
const invoiceWrite = (input: AccountingInvoiceInput): InvoiceWrite => {
  if (!isRecord(input)) {
    throw new TypeError(
      'createInvoice needs an invoice object such as { type, contactId, lineItems }',
    )
  }
  const kind = KIND_OF_TYPE.get(input.type)
  if (!kind) {
    throw new TypeError(
      `createInvoice type must be 'receivable' (a sales invoice) or 'payable' (a bill), got ${JSON.stringify(input.type)}`,
    )
  }
  const { contactKind } = INVOICE_ENTITIES[kind]
  const contact = parseTypedId(input.contactId, [contactKind])
  if (!contact) {
    throw new TypeError(
      `createInvoice contactId for a ${input.type} invoice must be a QuickBooks ${contactKind} id ` +
        `('${contactKind}:58' — the id upsertContact returns${contactKind === 'vendor' ? ' with isSupplier: true' : ''}), ` +
        `got ${JSON.stringify(input.contactId)}`,
    )
  }
  if (!Array.isArray(input.lineItems) || input.lineItems.length === 0) {
    throw new TypeError('createInvoice needs at least one line item')
  }
  const lines = input.lineItems.map((line, index) => validLine(line, index, kind))
  const status: unknown = input.status
  if (status === 'draft') {
    throw new TypeError(
      `createInvoice status 'draft' is not possible in QuickBooks: it has no draft ${kind}s, and ` +
        `every ${kind} it creates is in the books at once. Keep the draft in your own app until it ` +
        "is final, then create it with status: 'authorised' (or no status)",
    )
  }
  if (status !== undefined && status !== 'authorised') {
    throw badStatus('createInvoice status', status, "'authorised' (QuickBooks has no drafts)")
  }
  if (input.dueDate !== undefined && !isCalendarDate(input.dueDate)) {
    throw new TypeError(
      `createInvoice dueDate must be a calendar date written YYYY-MM-DD (e.g. '2026-12-31'), got ${JSON.stringify(input.dueDate)}`,
    )
  }
  if (input.currencyCode !== undefined && !/^[A-Za-z]{3}$/.test(input.currencyCode)) {
    throw new TypeError(
      `createInvoice currencyCode must be an ISO 4217 code such as 'USD', got ${JSON.stringify(input.currencyCode)}`,
    )
  }
  if (input.reference !== undefined && typeof input.reference !== 'string') {
    throw new TypeError('createInvoice reference must be a string')
  }
  const reference = input.reference?.trim()
  if (reference && kind === 'bill' && reference.length > MAX_BILL_NUMBER_LENGTH) {
    throw new TypeError(
      `createInvoice reference on a bill becomes the QuickBooks bill number, at most ${MAX_BILL_NUMBER_LENGTH} characters`,
    )
  }
  if (reference && kind === 'invoice' && reference.length > MAX_CUSTOMER_MEMO_LENGTH) {
    throw new TypeError(
      `createInvoice reference on a sales invoice is at most ${MAX_CUSTOMER_MEMO_LENGTH} characters`,
    )
  }
  return {
    kind,
    contactId: contact.id,
    lines,
    fields: {
      // Explicit, so unitAmount is always before tax whatever the company's
      // default (US companies always add sales tax on top).
      GlobalTaxCalculation: 'TaxExcluded',
      ...(input.dueDate === undefined ? {} : { DueDate: input.dueDate }),
      ...(input.currencyCode === undefined
        ? {}
        : { CurrencyRef: { value: input.currencyCode.toUpperCase() } }),
      ...(kind === 'invoice'
        ? {
            // QuickBooks numbers the invoice even when the company types
            // its own invoice numbers.
            DocNumber: 'AUTO_GENERATE',
            ...(reference ? { CustomerMemo: { value: reference } } : {}),
          }
        : reference
          ? // The bill number (shown as "Bill no.") is the supplier's invoice number.
            { DocNumber: reference }
          : {}),
    },
  }
}

/**
 * Builds the QuickBooks line for one validated line.
 * @param line - The validated line.
 * @param kind - Invoice or bill.
 * @param itemId - The sales item for the line's account (invoices only).
 * @returns The QuickBooks line.
 */
const lineBody = (
  line: ValidLine,
  kind: InvoiceKind,
  itemId: string | undefined,
): Record<string, unknown> => {
  const tax = line.taxType === undefined ? {} : { TaxCodeRef: { value: line.taxType } }
  // QuickBooks requires Amount = Qty × UnitPrice, rounded to cents.
  const amount = roundToCents(line.quantity * line.unitAmount)
  if (kind === 'invoice') {
    return {
      DetailType: 'SalesItemLineDetail',
      Amount: amount,
      Description: line.description,
      SalesItemLineDetail: {
        ItemRef: { value: itemId },
        Qty: line.quantity,
        UnitPrice: line.unitAmount,
        ...tax,
      },
    }
  }
  return {
    DetailType: 'AccountBasedExpenseLineDetail',
    Amount: amount,
    Description: line.description,
    AccountBasedExpenseLineDetail: { AccountRef: { value: line.accountCode }, ...tax },
  }
}

/**
 * Creates an invoice (`POST /invoice`) or a bill (`POST /bill`).
 * @param input - The invoice to create.
 * @param credentials - Token / realm / sandbox overrides.
 * @returns The created invoice, with QuickBooks' number and totals.
 * @throws {TypeError} When the input is invalid, or a sales line's income
 *   account has no Service or Non-inventory product posting to it.
 * @throws {QuickBooksApiError} When QuickBooks rejected the invoice.
 */
export const createInvoice = async (
  input: AccountingInvoiceInput,
  credentials: QuickBooksCredentials,
): Promise<AccountingInvoice> => {
  const { kind, contactId, lines, fields } = invoiceWrite(input)
  const { path, contactRef } = INVOICE_ENTITIES[kind]

  let items = new Map<string, string>()
  if (kind === 'invoice') {
    items = await salesItemsFor(new Set(lines.map((line) => line.accountCode)), credentials)
    lines.forEach((line, index) => {
      if (!items.has(line.accountCode)) {
        throw new TypeError(
          `createInvoice lineItems[${index}].accountCode ${JSON.stringify(line.accountCode)} has no ` +
            'active Service or Non-inventory product posting to it. A QuickBooks invoice line posts ' +
            'through a product, so pick an Income account a product uses, or create a Service ' +
            'product for this account in QuickBooks (Sales → Products and services)',
        )
      }
    })
  }

  const response = await quickBooksRequest(
    {
      operation: 'createInvoice',
      method: 'POST',
      path,
      body: {
        [contactRef]: { value: contactId },
        Line: lines.map((line) => lineBody(line, kind, items.get(line.accountCode))),
        ...fields,
      },
    },
    credentials,
  )
  return invoiceOf('createInvoice', kind, response)
}

/**
 * Reads an invoice by its id (`'invoice:129'` or `'bill:57'`), with its lines.
 * @param id - The invoice id.
 * @param credentials - Token / realm / sandbox overrides.
 * @returns The invoice, or `null` when none has that id (or `id` is not an invoice id).
 * @throws {QuickBooksApiError} When QuickBooks could not answer.
 */
export const getInvoice = async (
  id: string,
  credentials: QuickBooksCredentials,
): Promise<AccountingInvoice | null> => {
  const parsed = parseTypedId(id, INVOICE_KINDS)
  if (!parsed) return null
  const response = await quickBooksRequest(
    {
      operation: 'getInvoice',
      method: 'GET',
      path: `${INVOICE_ENTITIES[parsed.kind].path}/${parsed.id}`,
      accept: [400, 404],
    },
    credentials,
  )
  if (
    response.status === 404 ||
    (response.status === 400 && hasFaultCode(response, QUICKBOOKS_OBJECT_NOT_FOUND_CODE))
  ) {
    return null
  }
  if (response.status === 400) throw quickBooksHttpError('getInvoice', response)
  return invoiceOf('getInvoice', parsed.kind, response)
}

/** A validated `listInvoices()` call. */
interface InvoiceListQuery {
  /** The status conditions; `null` when no QuickBooks record can match. */
  conditions: readonly string[] | null
  /** The contact filter, when given. */
  contact: { kind: 'customer' | 'vendor'; id: string } | undefined
  /** The 1-based page. */
  page: number
}

/**
 * Validates `listInvoices()` options.
 * @param options - The caller's options.
 * @returns The status conditions, contact filter and page.
 * @throws {TypeError} When `status`, `contactId` or `page` is invalid.
 */
const listQuery = (options: AccountingListInvoicesOptions | undefined): InvoiceListQuery => {
  if (!isRecord(options ?? {})) {
    throw new TypeError(
      'listInvoices options must be an object such as { status, contactId, page }',
    )
  }
  const { status, contactId, page = 1 }: AccountingListInvoicesOptions = options ?? {}
  const key = typeof status === 'string' ? status.trim().toLowerCase() : undefined
  if (status !== undefined && (key === undefined || !STATUS_CONDITIONS.has(key))) {
    throw badStatus('listInvoices status', status, STATUS_LIST)
  }
  const contact =
    contactId === undefined ? undefined : parseTypedId(contactId, ['customer', 'vendor'] as const)
  if (contactId !== undefined && !contact) {
    throw new TypeError(
      `listInvoices contactId must be a contact id upsertContact returns ('customer:58' or 'vendor:12'), got ${JSON.stringify(contactId)}`,
    )
  }
  if (!Number.isInteger(page) || page < 1 || page > MAX_PAGE) {
    throw new TypeError(
      `listInvoices page must be an integer from 1 to ${MAX_PAGE}, got ${JSON.stringify(page)}`,
    )
  }
  return {
    conditions: key === undefined ? [] : (STATUS_CONDITIONS.get(key) ?? null),
    contact,
    page,
  }
}

/**
 * Reads one page of invoices or bills and maps them.
 * @param kind - Invoice or bill.
 * @param where - The conditions.
 * @param startPosition - The 1-based first row.
 * @param credentials - Token / realm / sandbox overrides.
 * @returns The invoices, in QuickBooks' order.
 * @throws {QuickBooksApiError} When QuickBooks could not answer or a record is unreadable.
 */
const listPage = async (
  kind: InvoiceKind,
  where: readonly string[],
  startPosition: number,
  credentials: QuickBooksCredentials,
): Promise<AccountingInvoice[]> => {
  const { entity } = INVOICE_ENTITIES[kind]
  const rows = await queryRows(
    'listInvoices',
    { entity, where, startPosition, maxResults: QUICKBOOKS_INVOICE_PAGE_SIZE },
    credentials,
  )
  return rows.map((row) => {
    const invoice = toInvoice(kind, row)
    if (!invoice)
      throw invalidResponse('listInvoices', { status: 200, body: row }, `a readable ${entity}`)
    return invoice
  })
}

/**
 * Lists one page of invoices (100 per page, with their lines). With a
 * customer `contactId` only that customer's invoices are read, with a vendor
 * one only its bills; without one, every invoice comes first, then every
 * bill (the page where invoices run out may be short).
 * @param options - Optional status / contact filters and the 1-based page.
 * @param credentials - Token / realm / sandbox overrides.
 * @returns The invoices on that page; an empty array past the last page.
 * @throws {TypeError} When an option is invalid.
 * @throws {QuickBooksApiError} When QuickBooks could not answer.
 */
export const listInvoices = async (
  options: AccountingListInvoicesOptions | undefined,
  credentials: QuickBooksCredentials,
): Promise<AccountingInvoice[]> => {
  const { conditions, contact, page } = listQuery(options)
  if (conditions === null) return []
  const offset = (page - 1) * QUICKBOOKS_INVOICE_PAGE_SIZE

  if (contact) {
    const kind: InvoiceKind = contact.kind === 'customer' ? 'invoice' : 'bill'
    const where = [
      ...conditions,
      `${INVOICE_ENTITIES[kind].contactRef} = ${quoteQueryLiteral(contact.id)}`,
    ]
    return listPage(kind, where, offset + 1, credentials)
  }

  const invoiceCount = await queryCount(
    'listInvoices',
    { entity: 'Invoice', where: conditions },
    credentials,
  )
  const invoicePages = Math.ceil(invoiceCount / QUICKBOOKS_INVOICE_PAGE_SIZE)
  if (page <= invoicePages) return listPage('invoice', conditions, offset + 1, credentials)
  const billOffset = (page - invoicePages - 1) * QUICKBOOKS_INVOICE_PAGE_SIZE
  return listPage('bill', conditions, billOffset + 1, credentials)
}
