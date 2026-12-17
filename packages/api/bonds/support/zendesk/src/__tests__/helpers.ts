/**
 * Shared test helpers: a recorded global `fetch` mock and Zendesk response builders.
 *
 * @module
 */

import { afterEach, beforeEach, expect, vi } from 'vitest'

/** The mocked global `fetch` the client calls (no SDK — the bond is dependency-free). */
export const mockFetch =
  vi.fn<(input: string | URL | Request, init?: RequestInit) => Promise<Response>>()

/** The settings every test runs with. */
export const SUBDOMAIN = 'acme'
export const EMAIL = 'support-bot@acme.com'
export const API_TOKEN = 'Abc123dEf456GhI789jKl012MnO345pQr678StU9'
export const BASE_URL = 'https://acme.zendesk.com/api/v2'
export const BASIC_AUTH = `Basic ${Buffer.from(`${EMAIL}/token:${API_TOKEN}`).toString('base64')}`

/** Ids the fixtures use. */
export const CONTACT_ID = '421337'
export const TICKET_ID = '35436'
export const AGENT_ID = '991267'
export const CREDENTIAL_AGENT_ID = '814860'

/** Timestamps Zendesk reports on the fixtures. */
export const CREATED_AT = '2026-12-01T09:00:00Z'
export const UPDATED_AT = '2026-12-01T09:10:00Z'
export const CREATED_ISO = new Date(CREATED_AT).toISOString()
export const UPDATED_ISO = new Date(UPDATED_AT).toISOString()

/**
 * Restores a clean environment, a fresh fetch mock and the test credentials
 * around every test of the calling `describe`.
 */
export const useZendeskTestEnv = (): void => {
  const originalEnv = process.env

  beforeEach(() => {
    vi.resetAllMocks()
    vi.stubGlobal('fetch', mockFetch)
    process.env = { ...originalEnv }
    process.env.ZENDESK_SUBDOMAIN = SUBDOMAIN
    process.env.ZENDESK_EMAIL = EMAIL
    process.env.ZENDESK_API_TOKEN = API_TOKEN
    delete process.env.ZENDESK_ACCESS_TOKEN
    delete process.env.ZENDESK_BASE_URL
    delete process.env.ZENDESK_WEBHOOK_SECRET
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    process.env = originalEnv
  })
}

/**
 * Builds a response the way Zendesk answers: JSON, or no body at all.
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
 * Builds Zendesk's `{ error, description }` body.
 * @param status - HTTP status.
 * @param error - Zendesk's error name.
 * @param description - Zendesk's description.
 * @param details - Validation details, for a `RecordInvalid` error.
 * @returns The error response.
 */
export const errorResponse = (
  status: number,
  error: string,
  description: string,
  details?: Record<string, unknown>,
): Response =>
  jsonResponse(
    status,
    { error, description, ...(details ? { details } : {}) },
    { 'X-Request-Id': '8a1b2c3d4e5f6a7b-IAD' },
  )

/** Zendesk's 404 for an unknown record. */
export const notFound = (): Response => errorResponse(404, 'RecordNotFound', 'Not found')

/**
 * Queues responses for the next fetch calls, in order.
 * @param responses - The responses to return.
 */
export const respondWith = (...responses: Response[]): void => {
  for (const response of responses) mockFetch.mockResolvedValueOnce(response)
}

/**
 * Builds a Zendesk user.
 * @param overrides - Fields to replace or add.
 * @returns The user as Zendesk returns it.
 */
export const zendeskUser = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: Number(CONTACT_ID),
  url: `${BASE_URL}/users/${CONTACT_ID}.json`,
  name: 'Ada Lovelace',
  email: 'ada@example.com',
  created_at: CREATED_AT,
  updated_at: UPDATED_AT,
  time_zone: 'London',
  phone: null,
  locale: 'en-US',
  role: 'end-user',
  verified: true,
  external_id: 'user_123',
  tags: [],
  active: true,
  suspended: false,
  user_fields: {},
  ...overrides,
})

/**
 * Builds a Zendesk ticket opened by the fixture contact.
 * @param overrides - Fields to replace or add.
 * @returns The ticket as Zendesk returns it.
 */
export const zendeskTicket = (
  overrides: Record<string, unknown> = {},
): Record<string, unknown> => ({
  url: `${BASE_URL}/tickets/${TICKET_ID}.json`,
  id: Number(TICKET_ID),
  external_id: null,
  via: { channel: 'api', source: { from: {}, to: {}, rel: null } },
  created_at: CREATED_AT,
  updated_at: UPDATED_AT,
  type: null,
  subject: 'Billing question',
  raw_subject: 'Billing question',
  description: 'Why was I charged twice?',
  priority: null,
  status: 'new',
  requester_id: Number(CONTACT_ID),
  submitter_id: Number(CONTACT_ID),
  assignee_id: null,
  organization_id: null,
  group_id: null,
  tags: [],
  ...overrides,
})

/**
 * Builds a Zendesk ticket comment.
 * @param id - The comment id.
 * @param authorId - The author's user id.
 * @param body - The comment text.
 * @param overrides - Fields to replace or add (`public`, `type`, `via`, …).
 * @returns The comment as Zendesk returns it.
 */
export const zendeskComment = (
  id: number,
  authorId: number,
  body: string,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> => ({
  id,
  type: 'Comment',
  author_id: authorId,
  body,
  html_body: `<div class="zd-comment"><p>${body}</p></div>`,
  plain_body: body,
  public: true,
  attachments: [],
  audit_id: id + 1,
  via: { channel: 'api', source: { from: {}, to: {}, rel: null } },
  created_at: CREATED_AT,
  metadata: { system: {}, custom: {} },
  ...overrides,
})

/**
 * Builds one cursor page of `GET /tickets/{id}/comments.json?include=users`.
 * @param comments - The comments on the page (newest first, as requested).
 * @param users - The sideloaded authors.
 * @param after - The next page's cursor; `undefined` on the last page.
 * @returns The response.
 */
export const commentsPage = (
  comments: Record<string, unknown>[],
  users: Record<string, unknown>[] = [],
  after?: string,
): Response =>
  jsonResponse(200, {
    comments,
    users,
    meta: { has_more: after !== undefined, after_cursor: after ?? null, before_cursor: null },
    links: { prev: null, next: null },
  })

/** A sideloaded end user (the fixture contact). */
export const requesterUser = (): Record<string, unknown> => ({
  id: Number(CONTACT_ID),
  name: 'Ada Lovelace',
  role: 'end-user',
})

/** A sideloaded agent. */
export const agentUser = (): Record<string, unknown> => ({
  id: Number(AGENT_ID),
  name: 'Grace Hopper',
  role: 'agent',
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
 * The method and path of every fetch call, e.g. `'GET /api/v2/tickets/35436.json'`.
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
