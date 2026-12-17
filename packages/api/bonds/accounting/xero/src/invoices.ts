/**
 * Xero invoices: `createInvoice()`, `getInvoice()` and `listInvoices()`.
 *
 * @see https://developer.xero.com/documentation/api/accounting/invoices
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

import { invalidResponse, type XeroCredentials, xeroRequest, type XeroResponse } from './client.js'
import { isCalendarDate, isGuid, isRecord, numberOf, stringOf, xeroDate } from './values.js'

/** Xero's invoice types, by core type. */
const XERO_TYPES = new Map<AccountingInvoiceType, string>([
  ['receivable', 'ACCREC'],
  ['payable', 'ACCPAY'],
])

/** Core invoice types, by Xero type. */
const CORE_TYPES = new Map<unknown, AccountingInvoiceType>([
  ['ACCREC', 'receivable'],
  ['ACCPAY', 'payable'],
])

/** Core statuses, by Xero status. A deleted draft reads as `'voided'`. */
const CORE_STATUSES = new Map<unknown, AccountingInvoiceStatus>([
  ['DRAFT', 'draft'],
  ['SUBMITTED', 'submitted'],
  ['AUTHORISED', 'authorised'],
  ['PAID', 'paid'],
  ['VOIDED', 'voided'],
  ['DELETED', 'voided'],
])

/** Xero's `Statuses` filter for each core status. */
const STATUS_FILTERS = new Map<string, string>([
  ['draft', 'DRAFT'],
  ['submitted', 'SUBMITTED'],
  ['authorised', 'AUTHORISED'],
  ['paid', 'PAID'],
  ['voided', 'VOIDED,DELETED'],
])

/** The statuses `listInvoices()` accepts, quoted for error messages. */
const STATUS_LIST = "'draft', 'submitted', 'authorised', 'paid' or 'voided'"

/**
 * Query parameters on every invoice read and write: four decimal places for
 * unit amounts, so `12.3456` is stored and read back unrounded.
 */
const UNIT_DECIMALS = { unitdp: '4' }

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
        ? " — spelled 'authorised', the British way, as Xero spells it"
        : ''),
  )

/**
 * Maps a Xero line item to the core shape. A description-only line (no
 * quantity or price) reads as quantity `0`, unit amount `0`.
 * @param raw - One entry of Xero's `LineItems` array.
 * @returns The line, or `undefined` when the entry is not an object.
 */
const toLineItem = (raw: unknown): AccountingLineItem | undefined => {
  if (!isRecord(raw)) return undefined
  const accountCode = stringOf(raw, 'AccountCode')
  const taxType = stringOf(raw, 'TaxType')
  return {
    description: typeof raw.Description === 'string' ? raw.Description : '',
    quantity: numberOf(raw, 'Quantity') ?? 0,
    unitAmount: numberOf(raw, 'UnitAmount') ?? 0,
    ...(accountCode ? { accountCode } : {}),
    ...(taxType ? { taxType } : {}),
  }
}

/**
 * Maps a Xero invoice to the core shape.
 * @param raw - One entry of Xero's `Invoices` array.
 * @returns The invoice, or `undefined` when the entry lacks an id, a known
 *   type or status, a contact, or readable line items.
 */
const toInvoice = (raw: unknown): AccountingInvoice | undefined => {
  if (!isRecord(raw)) return undefined
  const id = stringOf(raw, 'InvoiceID')
  const type = CORE_TYPES.get(raw.Type)
  const status = CORE_STATUSES.get(raw.Status)
  const contactId = stringOf(raw.Contact, 'ContactID')
  const rawLines = raw.LineItems ?? []
  if (!id || !type || !status || !contactId || !Array.isArray(rawLines)) return undefined
  const lineItems: AccountingLineItem[] = []
  for (const rawLine of rawLines) {
    const line = toLineItem(rawLine)
    if (!line) return undefined
    lineItems.push(line)
  }

  const invoiceNumber = stringOf(raw, 'InvoiceNumber')
  const contactName = stringOf(raw.Contact, 'Name')
  const currencyCode = stringOf(raw, 'CurrencyCode')
  const issueDate = xeroDate(raw.DateString, raw.Date)
  const dueDate = xeroDate(raw.DueDateString, raw.DueDate)
  const subtotal = numberOf(raw, 'SubTotal')
  const totalTax = numberOf(raw, 'TotalTax')
  const total = numberOf(raw, 'Total')
  const amountDue = numberOf(raw, 'AmountDue')
  return {
    id,
    ...(invoiceNumber ? { invoiceNumber } : {}),
    type,
    status,
    contactId,
    ...(contactName ? { contactName } : {}),
    ...(currencyCode ? { currencyCode } : {}),
    ...(issueDate ? { issueDate } : {}),
    ...(dueDate ? { dueDate } : {}),
    ...(subtotal === undefined ? {} : { subtotal }),
    ...(totalTax === undefined ? {} : { totalTax }),
    ...(total === undefined ? {} : { total }),
    ...(amountDue === undefined ? {} : { amountDue }),
    lineItems,
  }
}

/**
 * Reads every invoice of a Xero response.
 * @param operation - The provider operation, for errors.
 * @param response - The response.
 * @returns The invoices, in Xero's order.
 * @throws {XeroApiError} When the body has no `Invoices` array or an entry is unreadable.
 */
const invoicesOf = (operation: string, response: XeroResponse): AccountingInvoice[] => {
  const raw = isRecord(response.body) ? response.body.Invoices : undefined
  if (!Array.isArray(raw)) {
    throw invalidResponse(operation, response, 'an object with an Invoices array')
  }
  const invoices: AccountingInvoice[] = []
  for (const entry of raw) {
    const invoice = toInvoice(entry)
    if (!invoice) throw invalidResponse(operation, response, 'a list of readable invoices')
    invoices.push(invoice)
  }
  return invoices
}

/**
 * Validates one line of `createInvoice()` input and builds Xero's line item.
 * @param line - The caller's line.
 * @param index - The line's position, for messages.
 * @returns The Xero line item.
 * @throws {TypeError} When the line has no description or a non-numeric quantity or price.
 */
const lineItemBody = (line: unknown, index: number): Record<string, unknown> => {
  const where = `createInvoice lineItems[${index}]`
  if (!isRecord(line)) throw new TypeError(`${where} must be { description, quantity, unitAmount }`)
  if (typeof line.description !== 'string' || line.description.trim() === '') {
    throw new TypeError(`${where}.description must be a non-empty string`)
  }
  for (const key of ['quantity', 'unitAmount'] as const) {
    if (typeof line[key] !== 'number' || !Number.isFinite(line[key])) {
      throw new TypeError(
        `${where}.${key} must be a finite number${key === 'unitAmount' ? ' in currency units before tax (49.95, not cents)' : ''}`,
      )
    }
  }
  for (const key of ['accountCode', 'taxType'] as const) {
    if (line[key] !== undefined && (typeof line[key] !== 'string' || line[key] === '')) {
      throw new TypeError(`${where}.${key} must be a non-empty string when present`)
    }
  }
  return {
    Description: line.description,
    Quantity: line.quantity,
    UnitAmount: line.unitAmount,
    ...(line.accountCode === undefined ? {} : { AccountCode: line.accountCode }),
    ...(line.taxType === undefined ? {} : { TaxType: line.taxType }),
  }
}

/**
 * Validates `createInvoice()` input and builds Xero's invoice.
 * @param input - The caller's input.
 * @returns The Xero invoice to create.
 * @throws {TypeError} When any field is invalid.
 */
const invoiceBody = (input: AccountingInvoiceInput): Record<string, unknown> => {
  if (!isRecord(input)) {
    throw new TypeError(
      'createInvoice needs an invoice object such as { type, contactId, lineItems }',
    )
  }
  const xeroType = XERO_TYPES.get(input.type)
  if (!xeroType) {
    throw new TypeError(
      `createInvoice type must be 'receivable' (a sales invoice) or 'payable' (a bill), got ${JSON.stringify(input.type)}`,
    )
  }
  if (!isGuid(input.contactId)) {
    throw new TypeError(
      `createInvoice contactId must be a Xero ContactID (the id upsertContact returns), got ${JSON.stringify(input.contactId)}`,
    )
  }
  if (!Array.isArray(input.lineItems) || input.lineItems.length === 0) {
    throw new TypeError('createInvoice needs at least one line item')
  }
  const lineItems = input.lineItems.map((line, index) => lineItemBody(line, index))
  const status = input.status ?? 'draft'
  if (status !== 'draft' && status !== 'authorised') {
    throw badStatus('createInvoice status', status, "'draft' or 'authorised'")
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
  return {
    Type: xeroType,
    Contact: { ContactID: input.contactId },
    LineItems: lineItems,
    // Explicit, so unitAmount is always before tax whatever the
    // organisation's or contact's default.
    LineAmountTypes: 'Exclusive',
    Status: status === 'authorised' ? 'AUTHORISED' : 'DRAFT',
    ...(input.dueDate === undefined ? {} : { DueDate: input.dueDate }),
    ...(input.currencyCode === undefined ? {} : { CurrencyCode: input.currencyCode.toUpperCase() }),
    // Xero's Reference is for sales invoices only; on a bill, the field the
    // Xero app shows as "Reference" is the InvoiceNumber.
    ...(reference
      ? xeroType === 'ACCREC'
        ? { Reference: reference }
        : { InvoiceNumber: reference }
      : {}),
  }
}

/**
 * Creates an invoice (`PUT /Invoices`).
 * @param input - The invoice to create.
 * @param credentials - Token / tenant overrides.
 * @returns The created invoice, with Xero's number and totals.
 * @throws {TypeError} When the input is invalid.
 * @throws {XeroApiError} When Xero rejected the invoice.
 */
export const createInvoice = async (
  input: AccountingInvoiceInput,
  credentials: XeroCredentials,
): Promise<AccountingInvoice> => {
  const body = { Invoices: [invoiceBody(input)] }
  const response = await xeroRequest(
    { operation: 'createInvoice', method: 'PUT', path: '/Invoices', query: UNIT_DECIMALS, body },
    credentials,
  )
  const [invoice] = invoicesOf('createInvoice', response)
  if (!invoice)
    throw invalidResponse('createInvoice', response, 'an Invoices array with the invoice')
  return invoice
}

/**
 * Reads an invoice by its InvoiceID, with its line items.
 * @param id - The InvoiceID.
 * @param credentials - Token / tenant overrides.
 * @returns The invoice, or `null` when none has that id (or `id` is not a GUID).
 * @throws {XeroApiError} When Xero could not answer.
 */
export const getInvoice = async (
  id: string,
  credentials: XeroCredentials,
): Promise<AccountingInvoice | null> => {
  if (!isGuid(id)) return null
  const response = await xeroRequest(
    {
      operation: 'getInvoice',
      method: 'GET',
      path: `/Invoices/${encodeURIComponent(id)}`,
      query: UNIT_DECIMALS,
      accept: [404],
    },
    credentials,
  )
  if (response.status === 404) return null
  return invoicesOf('getInvoice', response)[0] ?? null
}

/**
 * Validates `listInvoices()` options and builds Xero's query.
 * @param options - The caller's options.
 * @returns The query parameters.
 * @throws {TypeError} When `status`, `contactId` or `page` is invalid.
 */
const listQuery = (
  options: AccountingListInvoicesOptions | undefined,
): Record<string, string | undefined> => {
  const { status, contactId, page = 1 }: AccountingListInvoicesOptions = options ?? {}
  if (!isRecord(options ?? {})) {
    throw new TypeError(
      'listInvoices options must be an object such as { status, contactId, page }',
    )
  }
  const statuses =
    status === undefined
      ? undefined
      : typeof status === 'string'
        ? STATUS_FILTERS.get(status.trim().toLowerCase())
        : undefined
  if (status !== undefined && !statuses) throw badStatus('listInvoices status', status, STATUS_LIST)
  if (contactId !== undefined && !isGuid(contactId)) {
    throw new TypeError(
      `listInvoices contactId must be a Xero ContactID (the id upsertContact returns), got ${JSON.stringify(contactId)}`,
    )
  }
  if (!Number.isInteger(page) || page < 1) {
    throw new TypeError(`listInvoices page must be an integer from 1, got ${JSON.stringify(page)}`)
  }
  return { ...UNIT_DECIMALS, page: String(page), Statuses: statuses, ContactIDs: contactId }
}

/**
 * Lists one page of invoices (100 per page, with line items).
 * @param options - Optional status / contact filters and the 1-based page.
 * @param credentials - Token / tenant overrides.
 * @returns The invoices on that page; an empty array past the last page.
 * @throws {TypeError} When an option is invalid.
 * @throws {XeroApiError} When Xero could not answer.
 */
export const listInvoices = async (
  options: AccountingListInvoicesOptions | undefined,
  credentials: XeroCredentials,
): Promise<AccountingInvoice[]> => {
  const query = listQuery(options)
  const response = await xeroRequest(
    { operation: 'listInvoices', method: 'GET', path: '/Invoices', query },
    credentials,
  )
  return invoicesOf('listInvoices', response)
}
