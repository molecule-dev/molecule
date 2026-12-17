/**
 * Shared test helpers: a recorded global `fetch` mock and Intercom response builders.
 *
 * @module
 */

import { afterEach, beforeEach, expect, vi } from 'vitest'

/** The mocked global `fetch` the client calls (no SDK — the bond is dependency-free). */
export const mockFetch =
  vi.fn<(input: string | URL | Request, init?: RequestInit) => Promise<Response>>()

/** The access token every test runs with. */
export const TOKEN = 'dG9r' + 'OjExMTExMTExXzIyMjJfMzMzM180NDQ0XzU1NTU1NTU1NTU1NToxOjA='

/** Ids the fixtures use. */
export const CONTACT_ID = '5ba682d23d7cf92bef87bfd4'
export const CONVERSATION_ID = '147258369'
export const ADMIN_ID = '991267'
export const TOKEN_ADMIN_ID = '814860'

/** Unix-second timestamps Intercom reports on the fixtures, and their ISO form. */
export const CREATED_AT = 1_766_000_000
export const UPDATED_AT = 1_766_000_600
export const CREATED_ISO = new Date(CREATED_AT * 1000).toISOString()
export const UPDATED_ISO = new Date(UPDATED_AT * 1000).toISOString()

/**
 * Restores a clean environment, a fresh fetch mock and the test token around
 * every test of the calling `describe`.
 */
export const useIntercomTestEnv = (): void => {
  const originalEnv = process.env

  beforeEach(() => {
    vi.resetAllMocks()
    vi.stubGlobal('fetch', mockFetch)
    process.env = { ...originalEnv }
    process.env.INTERCOM_ACCESS_TOKEN = TOKEN
    delete process.env.INTERCOM_BASE_URL
    delete process.env.INTERCOM_CLIENT_SECRET
    delete process.env.INTERCOM_IDENTITY_SECRET
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    process.env = originalEnv
  })
}

/**
 * Builds a response the way Intercom answers: JSON, or no body at all.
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
 * Builds Intercom's `error.list` body.
 * @param status - HTTP status.
 * @param code - Intercom's error code.
 * @param message - Intercom's message.
 * @returns The error response.
 */
export const errorResponse = (status: number, code: string, message: string): Response =>
  jsonResponse(status, {
    type: 'error.list',
    request_id: '000ifl5mf6h1sefbhv80',
    errors: [{ code, message }],
  })

/**
 * Queues responses for the next fetch calls, in order.
 * @param responses - The responses to return.
 */
export const respondWith = (...responses: Response[]): void => {
  for (const response of responses) mockFetch.mockResolvedValueOnce(response)
}

/**
 * Builds an Intercom contact.
 * @param overrides - Fields to replace or add.
 * @returns The contact as Intercom returns it.
 */
export const intercomContact = (
  overrides: Record<string, unknown> = {},
): Record<string, unknown> => ({
  type: 'contact',
  id: CONTACT_ID,
  workspace_id: 'ecahpwf5',
  external_id: 'user_123',
  role: 'user',
  email: 'ada@example.com',
  phone: null,
  name: 'Ada Lovelace',
  avatar: null,
  created_at: CREATED_AT,
  updated_at: UPDATED_AT,
  custom_attributes: {},
  ...overrides,
})

/**
 * Builds a conversation part.
 * @param id - The part id.
 * @param partType - Intercom's `part_type`.
 * @param body - The body (`null` for an event without one).
 * @param author - The author's type and id.
 * @param author.type - Intercom's author type.
 * @param author.id - The author's id.
 * @param createdAt - Unix seconds.
 * @returns The part as Intercom returns it.
 */
export const intercomPart = (
  id: string,
  partType: string,
  body: string | null,
  author: { type: string; id: string },
  createdAt = UPDATED_AT,
): Record<string, unknown> => ({
  type: 'conversation_part',
  id,
  part_type: partType,
  body,
  created_at: createdAt,
  updated_at: createdAt,
  notified_at: createdAt,
  assigned_to: null,
  author: { ...author, name: 'Someone', email: 'someone@example.com' },
  attachments: [],
  external_id: null,
  redacted: false,
})

/**
 * Builds an Intercom conversation started by the fixture contact.
 * @param overrides - Fields to replace or add.
 * @param parts - The conversation parts.
 * @returns The conversation as Intercom returns it.
 */
export const intercomConversation = (
  overrides: Record<string, unknown> = {},
  parts: Record<string, unknown>[] = [],
): Record<string, unknown> => ({
  type: 'conversation',
  id: CONVERSATION_ID,
  title: null,
  created_at: CREATED_AT,
  updated_at: UPDATED_AT,
  waiting_since: CREATED_AT,
  snoozed_until: null,
  open: true,
  state: 'open',
  read: false,
  priority: 'not_priority',
  admin_assignee_id: null,
  team_assignee_id: null,
  source: {
    type: 'conversation',
    id: '403918330',
    delivered_as: 'customer_initiated',
    subject: '',
    body: 'Why was I charged twice?',
    author: { type: 'user', id: CONTACT_ID, name: 'Ada Lovelace', email: 'ada@example.com' },
    attachments: [],
    url: null,
    redacted: false,
  },
  contacts: {
    type: 'contact.list',
    contacts: [{ type: 'contact', id: CONTACT_ID, external_id: 'user_123' }],
  },
  conversation_parts: {
    type: 'conversation_part.list',
    conversation_parts: parts,
    total_count: parts.length,
  },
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
 * The method and path of every fetch call, e.g. `'GET /contacts/5ba6…'`.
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
