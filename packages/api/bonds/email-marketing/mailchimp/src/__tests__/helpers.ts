/**
 * Shared test helpers: a recorded global `fetch` mock and Mailchimp response builders.
 *
 * @module
 */

import { afterEach, beforeEach, expect, vi } from 'vitest'

/** The mocked global `fetch` the client calls (no SDK — the bond is dependency-free). */
export const mockFetch =
  vi.fn<(input: string | URL | Request, init?: RequestInit) => Promise<Response>>()

/** The API key every test runs with (datacenter `us21`). */
export const API_KEY = '0123456789abcdef0123456789abcdef' + '-us21'

/** The API root that key resolves to. */
export const API_ROOT = 'https://us21.api.mailchimp.com/3.0'

/** The default audience every test runs with. */
export const LIST_ID = 'a1b2c3d4e5'

/** The test contact's email and its subscriber hash (MD5 of the lower-cased email). */
export const ADA = 'ada@example.com'
export const ADA_HASH = '3e3417d7ef77d5932a6734b916515ed5'

/** The URL path of the test contact in the default audience. */
export const MEMBER_PATH = `/3.0/lists/${LIST_ID}/members/${ADA_HASH}`

/** The URL path of the default audience. */
export const LIST_PATH = `/3.0/lists/${LIST_ID}`

/**
 * Restores a clean environment, a fresh fetch mock and the test key and
 * audience around every test of the calling `describe`.
 */
export const useMailchimpTestEnv = (): void => {
  const originalEnv = process.env

  beforeEach(() => {
    vi.resetAllMocks()
    vi.stubGlobal('fetch', mockFetch)
    process.env = { ...originalEnv }
    process.env.MAILCHIMP_API_KEY = API_KEY
    process.env.MAILCHIMP_LIST_ID = LIST_ID
    delete process.env.MAILCHIMP_BASE_URL
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    process.env = originalEnv
  })
}

/**
 * Builds a response the way Mailchimp answers: JSON, or no body at all.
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
 * Builds Mailchimp's problem-detail error body.
 * @param status - HTTP status.
 * @param title - Mailchimp's error title.
 * @param detail - Mailchimp's error detail.
 * @returns The error response.
 */
export const problem = (status: number, title: string, detail: string): Response =>
  new Response(
    JSON.stringify({
      type: 'https://mailchimp.com/developer/marketing/docs/errors/',
      title,
      status,
      detail,
      instance: '2f1c5a9e-0000-4000-8000-000000000001',
    }),
    { status, headers: { 'Content-Type': 'application/problem+json' } },
  )

/**
 * Mailchimp's 404 body.
 * @returns The response.
 */
export const notFound = (): Response =>
  problem(404, 'Resource Not Found', 'The requested resource could not be found.')

/**
 * Mailchimp's answer to `GET /lists/{id}?fields=id` for an existing audience.
 * @returns The response.
 */
export const listFound = (): Response => jsonResponse(200, { id: LIST_ID })

/**
 * Queues responses for the next fetch calls, in order.
 * @param responses - The responses to return.
 */
export const respondWith = (...responses: Response[]): void => {
  for (const response of responses) mockFetch.mockResolvedValueOnce(response)
}

/**
 * Builds an audience member as Mailchimp returns it.
 * @param overrides - Fields to replace.
 * @returns The member.
 */
export const member = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: ADA_HASH,
  email_address: ADA,
  unique_email_id: '8d2f8ad3c0',
  contact_id: 'b1e0f5a9c6d4e3f2a1b0c9d8e7f6a5b4',
  full_name: 'Ada Lovelace',
  web_id: 123456789,
  email_type: 'html',
  status: 'subscribed',
  merge_fields: { FNAME: 'Ada', LNAME: 'Lovelace', PLAN: 'pro', PHONE: '' },
  tags_count: 1,
  tags: [{ id: 101, name: 'signup-2026' }],
  list_id: LIST_ID,
  ...overrides,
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
 * The method and path of every fetch call, e.g. `'GET /3.0/lists/a1b2c3d4e5'`.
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
