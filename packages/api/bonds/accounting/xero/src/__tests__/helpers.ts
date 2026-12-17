/**
 * Shared test helpers: a recorded global `fetch` mock and Xero response builders.
 *
 * @module
 */

import { afterEach, beforeEach, expect, vi } from 'vitest'

/** The mocked global `fetch` the client calls (no SDK — the bond is dependency-free). */
export const mockFetch =
  vi.fn<(input: string | URL | Request, init?: RequestInit) => Promise<Response>>()

/** The access token every test runs with. */
export const TOKEN = 'xero-test-access-token'

/** The tenant id every test runs with. */
export const TENANT_ID = '6f0d3a8e-1c2b-4d5e-8f90-a1b2c3d4e5f6'

/** The path prefix of Xero's default base URL. */
const API_PREFIX = '/api.xro/2.0'

/** Fixture ids. */
export const CONTACT_ID = 'a3675fc4-f8dd-4f03-ba5b-f1870566bcd7'
export const OTHER_CONTACT_ID = 'b1c2d3e4-f5a6-4b7c-8d9e-0f1a2b3c4d5e'
export const INVOICE_ID = 'd4956132-ed94-4dd7-9eaa-aa22dfdf06f2'

/**
 * Restores a clean environment, a fresh fetch mock and the test credentials
 * around every test of the calling `describe`.
 */
export const useXeroTestEnv = (): void => {
  const originalEnv = process.env

  beforeEach(() => {
    vi.resetAllMocks()
    vi.stubGlobal('fetch', mockFetch)
    process.env = { ...originalEnv }
    process.env.XERO_ACCESS_TOKEN = TOKEN
    process.env.XERO_TENANT_ID = TENANT_ID
    delete process.env.XERO_BASE_URL
    delete process.env.XERO_WEBHOOK_KEY
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    process.env = originalEnv
  })
}

/**
 * Builds a response the way Xero answers: JSON, or no body at all.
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
 * Builds Xero's 400 `ValidationException` body with the given messages on
 * one element.
 * @param messages - The validation messages.
 * @returns The error response.
 */
export const validationResponse = (...messages: string[]): Response =>
  jsonResponse(400, {
    ErrorNumber: 10,
    Type: 'ValidationException',
    Message: 'A validation exception occurred',
    Elements: [
      {
        HasValidationErrors: true,
        ValidationErrors: messages.map((message) => ({ Message: message })),
      },
    ],
  })

/**
 * Queues responses for the next fetch calls, in order.
 * @param responses - The responses to return.
 */
export const respondWith = (...responses: Response[]): void => {
  for (const response of responses) mockFetch.mockResolvedValueOnce(response)
}

/**
 * Builds a Xero contact.
 * @param id - The ContactID.
 * @param name - The contact name.
 * @param extra - Extra fields.
 * @returns The contact as Xero returns it.
 */
export const xeroContact = (
  id: string,
  name: string,
  extra: Record<string, unknown> = {},
): Record<string, unknown> => ({
  ContactID: id,
  ContactStatus: 'ACTIVE',
  Name: name,
  EmailAddress: '',
  TaxNumber: '',
  IsSupplier: false,
  IsCustomer: false,
  Addresses: [],
  Phones: [],
  HasValidationErrors: false,
  ...extra,
})

/**
 * Builds a Xero sales invoice with one line.
 * @param extra - Fields to add or replace.
 * @returns The invoice as Xero returns it.
 */
export const xeroInvoice = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  Type: 'ACCREC',
  InvoiceID: INVOICE_ID,
  InvoiceNumber: 'INV-0042',
  Reference: 'order_1234',
  AmountDue: 57.44,
  AmountPaid: 0,
  Contact: { ContactID: CONTACT_ID, Name: 'Ada Lovelace Ltd', HasValidationErrors: false },
  DateString: '2026-12-17T00:00:00',
  Date: '/Date(1797465600000+0000)/',
  DueDateString: '2026-12-31T00:00:00',
  DueDate: '/Date(1798675200000+0000)/',
  Status: 'AUTHORISED',
  LineAmountTypes: 'Exclusive',
  LineItems: [
    {
      LineItemID: '5a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d',
      Description: 'Pro plan — December',
      Quantity: 1,
      UnitAmount: 49.95,
      AccountCode: '200',
      TaxType: 'OUTPUT2',
      TaxAmount: 7.49,
      LineAmount: 49.95,
    },
  ],
  SubTotal: 49.95,
  TotalTax: 7.49,
  Total: 57.44,
  CurrencyCode: 'USD',
  ...extra,
})

/** One fetch call, decoded. */
export interface RecordedCall {
  /** HTTP method. */
  method: string
  /** The full URL. */
  url: URL
  /** The URL path below the API prefix (still percent-encoded). */
  path: string
  /** The query parameters. */
  query: Record<string, string>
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
    return {
      method: init.method ?? 'GET',
      url,
      path: url.pathname.startsWith(API_PREFIX)
        ? url.pathname.slice(API_PREFIX.length)
        : url.pathname,
      query: Object.fromEntries(url.searchParams),
      headers: new Headers(init.headers),
      body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined,
      init,
    }
  })

/**
 * The method and path of every fetch call, e.g. `'PUT /Invoices'`.
 * @returns One line per call.
 */
export const callLines = (): string[] =>
  recordedCalls().map((call) => `${call.method} ${call.path}`)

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
