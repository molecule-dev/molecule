/**
 * Shared test helpers: a recorded global `fetch` mock and HubSpot response builders.
 *
 * @module
 */

import { afterEach, beforeEach, expect, vi } from 'vitest'

/** The mocked global `fetch` the client calls (no SDK — the bond is dependency-free). */
export const mockFetch =
  vi.fn<(input: string | URL | Request, init?: RequestInit) => Promise<Response>>()

/** The access token every test runs with. */
export const TOKEN = 'pat-na1-' + '11111111-2222-3333-4444-555555555555'

/** Timestamps HubSpot reports on the fixtures. */
export const CREATED_AT = '2026-12-01T10:00:00.000Z'
export const UPDATED_AT = '2026-12-17T15:00:00.000Z'

/** The standard contact properties every contact read requests. */
export const CONTACT_PROPS = 'email,firstname,lastname,phone,company,lifecyclestage'

/** The standard deal properties every deal read requests. */
export const DEAL_PROPS = 'dealname,dealstage,pipeline,amount,deal_currency_code,closedate'

/**
 * Restores a clean environment, a fresh fetch mock and the test token around
 * every test of the calling `describe`.
 */
export const useHubSpotTestEnv = (): void => {
  const originalEnv = process.env

  beforeEach(() => {
    vi.resetAllMocks()
    vi.stubGlobal('fetch', mockFetch)
    process.env = { ...originalEnv }
    process.env.HUBSPOT_ACCESS_TOKEN = TOKEN
    delete process.env.HUBSPOT_BASE_URL
    delete process.env.HUBSPOT_CLIENT_SECRET
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    process.env = originalEnv
  })
}

/**
 * Builds a response the way HubSpot answers: JSON, or no body at all.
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
 * Builds HubSpot's error body.
 * @param status - HTTP status.
 * @param category - HubSpot's error category.
 * @param message - HubSpot's message.
 * @returns The error response.
 */
export const errorResponse = (status: number, category: string, message: string): Response =>
  jsonResponse(status, {
    status: 'error',
    message,
    correlationId: 'c0ffee00-1234-4567-89ab-cdef01234567',
    category,
  })

/**
 * Queues responses for the next fetch calls, in order.
 * @param responses - The responses to return.
 */
export const respondWith = (...responses: Response[]): void => {
  for (const response of responses) mockFetch.mockResolvedValueOnce(response)
}

/**
 * Builds a HubSpot CRM object.
 * @param id - The record id.
 * @param properties - The returned properties.
 * @param extra - Extra top-level fields (e.g. `associations`).
 * @returns The object as HubSpot returns it.
 */
export const hubspotObject = (
  id: string,
  properties: Record<string, string | null>,
  extra: Record<string, unknown> = {},
): Record<string, unknown> => ({
  id,
  properties: { hs_object_id: id, ...properties },
  createdAt: CREATED_AT,
  updatedAt: UPDATED_AT,
  archived: false,
  ...extra,
})

/** One fetch call, decoded. */
export interface RecordedCall {
  /** HTTP method. */
  method: string
  /** The full URL. */
  url: URL
  /** The URL path (still percent-encoded). */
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
      path: url.pathname,
      query: Object.fromEntries(url.searchParams),
      headers: new Headers(init.headers),
      body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined,
      init,
    }
  })

/**
 * The method and path of every fetch call, e.g. `'PATCH /crm/v3/objects/contacts/51'`.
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
