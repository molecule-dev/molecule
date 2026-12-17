/**
 * Shared test helpers: a recorded global `fetch` mock and Salesforce response builders.
 *
 * @module
 */

import { afterEach, beforeEach, expect, vi } from 'vitest'

import { clearSalesforceTokenCache } from '../auth.js'

/** The mocked global `fetch` the client calls (no SDK — the bond is dependency-free). */
export const mockFetch =
  vi.fn<(input: string | URL | Request, init?: RequestInit) => Promise<Response>>()

/** The instance URL every test runs with. */
export const INSTANCE = 'https://acme.my.salesforce.com'

/** The REST root every test's calls go to. */
export const API_PATH = '/services/data/v62.0'

/** The static access token every test runs with. */
export const TOKEN = '00D5g000004TEST!' + 'AQ4AQFakeSessionTokenForTests'

/** Timestamps as Salesforce reports them, and as the bond returns them. */
export const SF_CREATED = '2026-12-01T10:00:00.000+0000'
export const SF_UPDATED = '2026-12-17T15:00:00.000+0000'
export const CREATED_AT = '2026-12-01T10:00:00.000Z'
export const UPDATED_AT = '2026-12-17T15:00:00.000Z'

/**
 * Fixture ids: canonical 18-character ids whose case suffix was worked out by
 * hand from Salesforce's documented algorithm (5-character chunks, one bit
 * per upper-case letter, alphabet A–Z0–5).
 */
export const CONTACT_ID = '003A0000006Vm9rIAC'
export const CONTACT_ID_2 = '003000000000002AAA'
export const CONTACT_ID_3 = '003000000000003AAA'
export const DEAL_ID = '006000000000001AAA'
export const ACCOUNT_ID = '001000000000001AAA'
export const ROLE_ID = '00K000000000001EAA'
export const ROLE_ID_2 = '00K000000000002EAA'

/** The fields every contact read selects (default options). */
export const CONTACT_SELECT =
  'Id, CreatedDate, LastModifiedDate, Email, FirstName, LastName, Phone, Account.Name'

/** The fields every deal read selects (default options), plus the contact-role subquery. */
export const DEAL_SELECT =
  'Id, CreatedDate, LastModifiedDate, Name, StageName, Amount, CloseDate, AccountId, ' +
  '(SELECT ContactId FROM OpportunityContactRoles)'

/**
 * Restores a clean environment, a fresh fetch mock, an empty token cache and
 * the test instance + token around every test of the calling `describe`.
 */
export const useSalesforceTestEnv = (): void => {
  const originalEnv = process.env

  beforeEach(() => {
    vi.resetAllMocks()
    vi.stubGlobal('fetch', mockFetch)
    clearSalesforceTokenCache()
    process.env = { ...originalEnv }
    for (const key of Object.keys(process.env)) {
      if (key.startsWith('SALESFORCE_')) delete process.env[key]
    }
    process.env.SALESFORCE_INSTANCE_URL = INSTANCE
    process.env.SALESFORCE_ACCESS_TOKEN = TOKEN
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.useRealTimers()
    process.env = originalEnv
  })
}

/**
 * Builds a response the way Salesforce answers: JSON, or no body at all.
 * @param status - HTTP status.
 * @param body - JSON body; omitted for an empty body (e.g. 204).
 * @returns The response.
 */
export const jsonResponse = (status: number, body?: unknown): Response =>
  body === undefined
    ? new Response(null, { status })
    : new Response(JSON.stringify(body), {
        status,
        headers: { 'Content-Type': 'application/json' },
      })

/**
 * Builds Salesforce's REST error body: an array of `{ message, errorCode, fields }`.
 * @param status - HTTP status.
 * @param errorCode - Salesforce's error code.
 * @param message - Salesforce's message.
 * @param fields - The fields blamed.
 * @returns The error response.
 */
export const sfError = (
  status: number,
  errorCode: string,
  message: string,
  fields: string[] = [],
): Response => jsonResponse(status, [{ message, errorCode, fields }])

/**
 * Builds a SOQL query result.
 * @param records - The records.
 * @param nextRecordsUrl - The next batch's URL, for a result that is not done.
 * @returns The response.
 */
export const queryResult = (
  records: Record<string, unknown>[],
  nextRecordsUrl?: string,
): Response =>
  jsonResponse(200, {
    totalSize: records.length,
    done: nextRecordsUrl === undefined,
    records,
    ...(nextRecordsUrl === undefined ? {} : { nextRecordsUrl }),
  })

/**
 * Builds an sObject create answer.
 * @param id - The new record's id.
 * @returns The 201 response.
 */
export const created = (id: string): Response =>
  jsonResponse(201, { id, success: true, errors: [] })

/**
 * Queues responses for the next fetch calls, in order.
 * @param responses - The responses to return.
 */
export const respondWith = (...responses: Response[]): void => {
  for (const response of responses) mockFetch.mockResolvedValueOnce(response)
}

/**
 * Builds a Contact record as SOQL returns it.
 * @param id - The record id.
 * @param fields - Fields to set or override.
 * @returns The record.
 */
export const contactRecord = (
  id: string,
  fields: Record<string, unknown> = {},
): Record<string, unknown> => ({
  attributes: { type: 'Contact', url: `${API_PATH}/sobjects/Contact/${id}` },
  Id: id,
  CreatedDate: SF_CREATED,
  LastModifiedDate: SF_UPDATED,
  Email: 'ada@example.com',
  FirstName: 'Ada',
  LastName: 'Lovelace',
  Phone: null,
  Account: null,
  ...fields,
})

/**
 * Builds an Opportunity record as SOQL returns it, with its contact-role subquery.
 * @param id - The record id.
 * @param fields - Fields to set or override.
 * @param contactIds - The contacts of its roles.
 * @returns The record.
 */
export const opportunityRecord = (
  id: string,
  fields: Record<string, unknown> = {},
  contactIds: string[] = [],
): Record<string, unknown> => ({
  attributes: { type: 'Opportunity', url: `${API_PATH}/sobjects/Opportunity/${id}` },
  Id: id,
  CreatedDate: SF_CREATED,
  LastModifiedDate: SF_UPDATED,
  Name: 'Pro plan',
  StageName: 'Prospecting',
  Amount: 1200,
  CloseDate: '2026-12-31',
  AccountId: null,
  OpportunityContactRoles:
    contactIds.length === 0
      ? null
      : {
          totalSize: contactIds.length,
          done: true,
          records: contactIds.map((contactId) => ({
            attributes: { type: 'OpportunityContactRole' },
            ContactId: contactId,
          })),
        },
  ...fields,
})

/** One fetch call, decoded. */
export interface RecordedCall {
  /** HTTP method. */
  method: string
  /** The full URL. */
  url: URL
  /** The URL path below the REST root (or the full path for other calls). */
  path: string
  /** The query parameters. */
  query: Record<string, string>
  /** The decoded SOQL of a `/query` call, else `undefined`. */
  soql: string | undefined
  /** The request headers. */
  headers: Headers
  /** The parsed JSON body, the raw body of a form post, or `undefined`. */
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
    const path = url.pathname.startsWith(API_PATH)
      ? url.pathname.slice(API_PATH.length)
      : url.pathname
    const raw = init.body
    let body: unknown
    if (typeof raw === 'string') {
      try {
        body = JSON.parse(raw)
      } catch (_error) {
        // Intentional: a form-encoded token request body is kept as text.
        body = raw
      }
    }
    return {
      method: init.method ?? 'GET',
      url,
      path,
      query: Object.fromEntries(url.searchParams),
      soql: path === '/query' ? (url.searchParams.get('q') ?? undefined) : undefined,
      headers: new Headers(init.headers),
      body,
      init,
    }
  })

/**
 * The method and path of every fetch call, e.g. `'PATCH /sobjects/Contact/003…'`.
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
 * Returns the SOQL of the n-th call, failing the test when it is not a query.
 * @param index - The call index.
 * @returns The SOQL statement.
 */
export const soqlAt = (index: number): string => {
  const soql = callAt(index).soql
  expect(soql, `fetch call #${index} is a SOQL query`).toBeDefined()
  return soql as string
}

/**
 * Runs a call that must throw and returns what it threw.
 * @param run - The call expected to reject.
 * @returns The rejection value.
 */
export const rejectionOf = async (run: () => Promise<unknown>): Promise<unknown> => {
  try {
    await run()
  } catch (error) {
    return error
  }
  throw new Error('expected the call to reject, but it resolved')
}
