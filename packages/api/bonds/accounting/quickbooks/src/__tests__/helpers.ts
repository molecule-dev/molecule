/**
 * Shared test helpers: a recorded global `fetch` mock and QuickBooks
 * response builders.
 *
 * @module
 */

import { afterEach, beforeEach, expect, vi } from 'vitest'

/** The mocked global `fetch` the client calls (no SDK — the bond is dependency-free). */
export const mockFetch =
  vi.fn<(input: string | URL | Request, init?: RequestInit) => Promise<Response>>()

/** The access token every test runs with. */
export const TOKEN = 'quickbooks-test-access-token'

/** The realm (company) id every test runs with. */
export const REALM_ID = '9341453050298765'

/** The path prefix of every call to the test company. */
const COMPANY_PREFIX = `/v3/company/${REALM_ID}`

/**
 * Restores a clean environment, a fresh fetch mock and the test credentials
 * around every test of the calling `describe`.
 */
export const useQuickBooksTestEnv = (): void => {
  const originalEnv = process.env

  beforeEach(() => {
    vi.resetAllMocks()
    vi.stubGlobal('fetch', mockFetch)
    process.env = { ...originalEnv }
    process.env.QUICKBOOKS_ACCESS_TOKEN = TOKEN
    process.env.QUICKBOOKS_REALM_ID = REALM_ID
    delete process.env.QUICKBOOKS_SANDBOX
    delete process.env.QUICKBOOKS_BASE_URL
    delete process.env.QUICKBOOKS_VERIFIER_TOKEN
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    process.env = originalEnv
  })
}

/**
 * Builds a response the way QuickBooks answers: JSON, or no body at all.
 * @param status - HTTP status.
 * @param body - JSON body; omitted for an empty body.
 * @param headers - Extra response headers.
 * @returns The response.
 */
export const jsonResponse = (
  status: number,
  body?: unknown,
  headers: Record<string, string> = {},
): Response =>
  body === undefined
    ? new Response(null, { status, headers })
    : new Response(JSON.stringify(body), {
        status,
        headers: { 'Content-Type': 'application/json', ...headers },
      })

/**
 * Builds a QuickBooks fault response (`{ Fault: { Error: [...], type } }`).
 * @param status - HTTP status.
 * @param code - The error code (e.g. `'6240'`).
 * @param message - The short message.
 * @param detail - The longer explanation.
 * @param type - The fault type.
 * @returns The error response.
 */
export const faultResponse = (
  status: number,
  code: string,
  message: string,
  detail = '',
  type = 'ValidationFault',
): Response =>
  jsonResponse(
    status,
    {
      Fault: { Error: [{ Message: message, Detail: detail, code, element: '' }], type },
      time: '2026-12-17T07:00:00.000-08:00',
    },
    { intuit_tid: '1-6761a2b3-0f1e2d3c4b5a69788796a5b4' },
  )

/** QuickBooks' "Object Not Found" answer for a read of a missing or deleted record. */
export const notFoundResponse = (): Response =>
  faultResponse(
    400,
    '610',
    'Object Not Found',
    "Object Not Found : Something you're trying to use has been made inactive. Check the fields with accounts, customers, items, vendors or employees.",
  )

/**
 * Builds a single-entity answer (`{ Invoice: {...}, time }`).
 * @param entity - The entity key.
 * @param record - The record.
 * @returns The response.
 */
export const entityResponse = (entity: string, record: Record<string, unknown>): Response =>
  jsonResponse(200, { [entity]: record, time: '2026-12-17T07:00:00.000-08:00' })

/**
 * Builds a query answer (`{ QueryResponse: { <Entity>: [...] } }`); no rows
 * gives the empty `QueryResponse` QuickBooks sends.
 * @param entity - The entity key.
 * @param rows - The rows.
 * @returns The response.
 */
export const queryResponse = (entity: string, rows: unknown[]): Response =>
  jsonResponse(200, {
    QueryResponse:
      rows.length === 0 ? {} : { [entity]: rows, startPosition: 1, maxResults: rows.length },
    time: '2026-12-17T07:00:00.000-08:00',
  })

/**
 * Builds a `select count(*)` answer.
 * @param totalCount - The count.
 * @returns The response.
 */
export const countResponse = (totalCount: number): Response =>
  jsonResponse(200, { QueryResponse: { totalCount }, time: '2026-12-17T07:00:00.000-08:00' })

/**
 * Queues responses for the next fetch calls, in order.
 * @param responses - The responses to return.
 */
export const respondWith = (...responses: Response[]): void => {
  for (const response of responses) mockFetch.mockResolvedValueOnce(response)
}

/**
 * Builds a QuickBooks Customer.
 * @param id - The `Id`.
 * @param name - The display name.
 * @param extra - Fields to add or replace.
 * @returns The customer as QuickBooks returns it.
 */
export const qbCustomer = (
  id: string,
  name: string,
  extra: Record<string, unknown> = {},
): Record<string, unknown> => ({
  Taxable: false,
  Job: false,
  BillWithParent: false,
  Balance: 0,
  CurrencyRef: { value: 'USD', name: 'United States Dollar' },
  domain: 'QBO',
  sparse: false,
  Id: id,
  SyncToken: '0',
  FullyQualifiedName: name,
  DisplayName: name,
  PrintOnCheckName: name,
  Active: true,
  ...extra,
})

/**
 * Builds a QuickBooks Vendor.
 * @param id - The `Id`.
 * @param name - The display name.
 * @param extra - Fields to add or replace.
 * @returns The vendor as QuickBooks returns it.
 */
export const qbVendor = (
  id: string,
  name: string,
  extra: Record<string, unknown> = {},
): Record<string, unknown> => ({
  Balance: 0,
  Vendor1099: false,
  CurrencyRef: { value: 'USD', name: 'United States Dollar' },
  domain: 'QBO',
  sparse: false,
  Id: id,
  SyncToken: '0',
  DisplayName: name,
  PrintOnCheckName: name,
  Active: true,
  ...extra,
})

/**
 * Builds a QuickBooks Invoice with one sales line and a subtotal line.
 * @param extra - Fields to add or replace.
 * @returns The invoice as QuickBooks returns it.
 */
export const qbInvoice = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  AllowIPNPayment: false,
  domain: 'QBO',
  sparse: false,
  Id: '129',
  SyncToken: '0',
  DocNumber: '1037',
  TxnDate: '2026-12-17',
  CurrencyRef: { value: 'USD', name: 'United States Dollar' },
  LinkedTxn: [],
  Line: [
    {
      Id: '1',
      LineNum: 1,
      Description: 'Pro plan — December',
      Amount: 49.95,
      DetailType: 'SalesItemLineDetail',
      SalesItemLineDetail: {
        ItemRef: { value: '1', name: 'Services' },
        UnitPrice: 49.95,
        Qty: 1,
        ItemAccountRef: { value: '79', name: 'Services' },
        TaxCodeRef: { value: 'TAX' },
      },
    },
    { Amount: 49.95, DetailType: 'SubTotalLineDetail', SubTotalLineDetail: {} },
  ],
  TxnTaxDetail: { TotalTax: 4.12 },
  CustomerRef: { value: '58', name: 'Ada Lovelace Ltd' },
  CustomerMemo: { value: 'order_1234' },
  DueDate: '2026-12-31',
  TotalAmt: 54.07,
  GlobalTaxCalculation: 'TaxExcluded',
  PrintStatus: 'NotSet',
  EmailStatus: 'NotSet',
  Balance: 54.07,
  ...extra,
})

/**
 * Builds a QuickBooks Bill with one account line.
 * @param extra - Fields to add or replace.
 * @returns The bill as QuickBooks returns it.
 */
export const qbBill = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  domain: 'QBO',
  sparse: false,
  Id: '57',
  SyncToken: '0',
  DocNumber: 'SUP-881',
  TxnDate: '2026-12-17',
  CurrencyRef: { value: 'USD', name: 'United States Dollar' },
  Line: [
    {
      Id: '1',
      LineNum: 1,
      Description: 'Hosting — December',
      Amount: 120,
      DetailType: 'AccountBasedExpenseLineDetail',
      AccountBasedExpenseLineDetail: {
        AccountRef: { value: '7', name: 'Utilities' },
        BillableStatus: 'NotBillable',
        TaxCodeRef: { value: 'NON' },
      },
    },
  ],
  VendorRef: { value: '12', name: 'Cloud Hosting Co' },
  APAccountRef: { value: '33', name: 'Accounts Payable (A/P)' },
  DueDate: '2027-01-16',
  TotalAmt: 120,
  Balance: 120,
  ...extra,
})

/**
 * Builds a QuickBooks Item.
 * @param id - The `Id`.
 * @param type - `'Service'`, `'NonInventory'`, `'Inventory'`, …
 * @param incomeAccountId - The income account it posts to.
 * @param extra - Fields to add or replace.
 * @returns The item as QuickBooks returns it.
 */
export const qbItem = (
  id: string,
  type: string,
  incomeAccountId: string | undefined,
  extra: Record<string, unknown> = {},
): Record<string, unknown> => ({
  Name: `Item ${id}`,
  Active: true,
  FullyQualifiedName: `Item ${id}`,
  Taxable: false,
  UnitPrice: 0,
  Type: type,
  ...(incomeAccountId === undefined
    ? {}
    : { IncomeAccountRef: { value: incomeAccountId, name: `Account ${incomeAccountId}` } }),
  domain: 'QBO',
  sparse: false,
  Id: id,
  SyncToken: '0',
  ...extra,
})

/**
 * Builds a QuickBooks Account.
 * @param id - The `Id`.
 * @param name - The account name.
 * @param accountType - The `AccountType` (e.g. `'Income'`).
 * @param extra - Fields to add or replace.
 * @returns The account as QuickBooks returns it.
 */
export const qbAccount = (
  id: string,
  name: string,
  accountType: string,
  extra: Record<string, unknown> = {},
): Record<string, unknown> => ({
  Name: name,
  SubAccount: false,
  FullyQualifiedName: name,
  Active: true,
  Classification: accountType === 'Income' ? 'Revenue' : 'Expense',
  AccountType: accountType,
  CurrentBalance: 0,
  CurrencyRef: { value: 'USD', name: 'United States Dollar' },
  domain: 'QBO',
  sparse: false,
  Id: id,
  SyncToken: '0',
  ...extra,
})

/** One fetch call, decoded. */
export interface RecordedCall {
  /** HTTP method. */
  method: string
  /** The full URL. */
  url: URL
  /** The URL path below `/v3/company/{realmId}`. */
  path: string
  /** The query parameters. */
  params: Record<string, string>
  /** The query-language statement (`params.query`), when the call is `GET /query`. */
  statement: string | undefined
  /** The request headers. */
  headers: Headers
  /** The parsed JSON body, or `undefined`. */
  body: unknown
  /** The raw init. */
  init: RequestInit
}

/**
 * Decodes every fetch call made so far.
 * @returns The calls, in order.
 */
export const recordedCalls = (): RecordedCall[] =>
  mockFetch.mock.calls.map(([input, init = {}]) => {
    const url = new URL(String(input))
    const params = Object.fromEntries(url.searchParams)
    return {
      method: init.method ?? 'GET',
      url,
      path: url.pathname.startsWith(COMPANY_PREFIX)
        ? url.pathname.slice(COMPANY_PREFIX.length)
        : url.pathname,
      params,
      statement: params.query,
      headers: new Headers(init.headers),
      body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined,
      init,
    }
  })

/**
 * The method and path of every fetch call, e.g. `'POST /invoice'`; a query
 * shows its statement: `'GET /query select * from Item …'`.
 * @returns One line per call.
 */
export const callLines = (): string[] =>
  recordedCalls().map(
    (call) => `${call.method} ${call.path}${call.statement ? ` ${call.statement}` : ''}`,
  )

/**
 * Returns the n-th decoded call, failing the test when it does not exist.
 * @param index - The call index.
 * @returns The call.
 */
export const callAt = (index: number): RecordedCall => {
  const call = recordedCalls()[index]
  expect(call, `fetch call #${index}`).toBeDefined()
  return call as RecordedCall
}

/**
 * Runs a call that must throw and returns what it threw.
 * @param run - The call expected to reject (or throw).
 * @returns The rejection value.
 */
export const rejectionOf = async (run: () => unknown): Promise<unknown> => {
  try {
    await run()
  } catch (error) {
    return error
  }
  throw new Error('expected the call to reject, but it resolved')
}
