/**
 * Shared test helpers: a recorded global `fetch` mock and Loops response builders.
 *
 * @module
 */

import { afterEach, beforeEach, expect, vi } from 'vitest'

/** The mocked global `fetch` the client calls (no SDK — the bond is dependency-free). */
export const mockFetch =
  vi.fn<(input: string | URL | Request, init?: RequestInit) => Promise<Response>>()

/** The API key every test runs with. */
export const API_KEY = 'loops-test-key-0001'

/** Loops' API root. */
export const API_ROOT = 'https://app.loops.so/api/v1'

/** The test contact's email and Loops id. */
export const ADA = 'ada@example.com'
export const ADA_ID = 'cll6b3i8901a9jx0oyktl2m4u'

/** A Loops mailing list id. */
export const LIST = 'cm06f5v0e45nf0ml5754o9cix'

/** Request lines of the endpoints, as `callLines()` prints them. */
export const FIND = 'GET /api/v1/contacts/find'
export const UPDATE = 'PUT /api/v1/contacts/update'
export const DELETE = 'POST /api/v1/contacts/delete'
export const EVENT = 'POST /api/v1/events/send'

/**
 * Restores a clean environment, a fresh fetch mock and the test key around
 * every test of the calling `describe`.
 */
export const useLoopsTestEnv = (): void => {
  const originalEnv = process.env

  beforeEach(() => {
    vi.resetAllMocks()
    vi.stubGlobal('fetch', mockFetch)
    process.env = { ...originalEnv }
    process.env.LOOPS_API_KEY = API_KEY
    delete process.env.LOOPS_BASE_URL
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    process.env = originalEnv
  })
}

/**
 * Builds a JSON response (or one with no body).
 * @param status - HTTP status.
 * @param body - JSON body; omitted for an empty body.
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
 * Builds Loops' error body.
 * @param status - HTTP status.
 * @param message - Loops' message.
 * @returns The error response.
 */
export const loopsError = (status: number, message: string): Response =>
  jsonResponse(status, { success: false, message })

/**
 * Builds a contact as `/contacts/find` returns it.
 * @param overrides - Fields to replace or add.
 * @returns The contact.
 */
export const loopsContact = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: ADA_ID,
  email: ADA,
  firstName: 'Ada',
  lastName: 'Lovelace',
  source: 'API',
  subscribed: true,
  userGroup: '',
  userId: null,
  mailingLists: {},
  optInStatus: null,
  planName: 'pro',
  betaTester: true,
  ...overrides,
})

/**
 * `/contacts/find` answering with one contact.
 * @param overrides - Fields of the contact to replace or add.
 * @returns The response.
 */
export const found = (overrides: Record<string, unknown> = {}): Response =>
  jsonResponse(200, [loopsContact(overrides)])

/**
 * `/contacts/find` answering with no contact.
 * @returns The response.
 */
export const none = (): Response => jsonResponse(200, [])

/**
 * `/contacts/update` answering success.
 * @returns The response.
 */
export const updated = (): Response => jsonResponse(200, { success: true, id: ADA_ID })

/**
 * Queues responses for the next fetch calls, in order.
 * @param responses - The responses to return.
 */
export const respondWith = (...responses: Response[]): void => {
  for (const response of responses) mockFetch.mockResolvedValueOnce(response)
}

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
 * The method and path of every fetch call, e.g. `'GET /api/v1/contacts/find'`.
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
