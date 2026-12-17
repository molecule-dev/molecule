/**
 * Shared test helpers: a recorded global `fetch` mock and Linear response builders.
 *
 * @module
 */

import { afterEach, beforeEach, expect, vi } from 'vitest'

/** The mocked global `fetch` the client calls (no SDK — the bond is dependency-free). */
export const mockFetch =
  vi.fn<(input: string | URL | Request, init?: RequestInit) => Promise<Response>>()

/** The personal API key every test runs with. */
export const API_KEY = 'lin_api_' + 'TESTKEY0000000000000000000000000000000000'

/** Fixture ids (Linear ids are UUIDs). */
export const TEAM_ID = '7d4f1a8e-1b2c-4d3e-8f90-a1b2c3d4e5f6'
export const TEAM_ID_2 = '8e5a2b9f-2c3d-4e4f-9a01-b2c3d4e5f6a7'
export const PROJECT_ID = '0b1c2d3e-4f50-4617-8293-a4b5c6d7e8f9'
export const STATE_ID = '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d'
export const USER_ID = '2b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e'
export const LABEL_ID = '3c4d5e6f-7a8b-4c9d-8e1f-2a3b4c5d6e7f'
export const ISSUE_ID = '5e6f7a8b-9c0d-4e1f-a2b3-c4d5e6f7a8b9'
export const COMMENT_ID = 'c1d2e3f4-a5b6-4c7d-8e9f-0a1b2c3d4e5f'

/** Timestamps Linear reports on the fixtures. */
export const CREATED_AT = '2026-12-01T10:00:00.000Z'
export const UPDATED_AT = '2026-12-17T15:00:00.000Z'

/**
 * Restores a clean environment, a fresh fetch mock and the test key around
 * every test of the calling `describe`.
 */
export const useLinearTestEnv = (): void => {
  const originalEnv = process.env

  beforeEach(() => {
    vi.resetAllMocks()
    vi.stubGlobal('fetch', mockFetch)
    process.env = { ...originalEnv }
    process.env.LINEAR_API_KEY = API_KEY
    delete process.env.LINEAR_BASE_URL
    delete process.env.LINEAR_WEBHOOK_SECRET
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    process.env = originalEnv
  })
}

/**
 * Builds a JSON response.
 * @param status - HTTP status.
 * @param body - JSON body.
 * @param headers - Extra headers.
 * @returns The response.
 */
export const jsonResponse = (
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  })

/**
 * Builds Linear's success answer: HTTP 200 with `{ data }`.
 * @param data - The `data` object.
 * @returns The response.
 */
export const dataResponse = (data: Record<string, unknown>): Response => jsonResponse(200, { data })

/**
 * Builds one GraphQL error the way Linear shapes it.
 * @param message - The raw message.
 * @param extensions - The `extensions` object.
 * @param path - The failing field path.
 * @returns The error entry.
 */
export const gqlError = (
  message: string,
  extensions: Record<string, unknown> = {},
  path?: string[],
): Record<string, unknown> => ({
  message,
  ...(path ? { path } : {}),
  extensions,
})

/** Linear's answer for an entity that does not exist (HTTP 200, `data: null`). */
export const notFoundError = (path: string): Record<string, unknown> =>
  gqlError(
    'Entity not found: Issue',
    {
      type: 'invalid input',
      code: 'INPUT_ERROR',
      statusCode: 400,
      userError: true,
      userPresentableMessage: 'Could not find referenced Issue.',
    },
    [path],
  )

/**
 * Builds a GraphQL error response.
 * @param status - HTTP status (Linear uses 200 for many failures).
 * @param errors - The `errors` array.
 * @param data - Partial `data`, when the server returned some.
 * @param headers - Extra headers.
 * @returns The response.
 */
export const errorsResponse = (
  status: number,
  errors: unknown[],
  data: unknown = null,
  headers: Record<string, string> = {},
): Response => jsonResponse(status, { errors, data }, headers)

/**
 * Queues responses for the next fetch calls, in order.
 * @param responses - The responses to return.
 */
export const respondWith = (...responses: Response[]): void => {
  for (const response of responses) mockFetch.mockResolvedValueOnce(response)
}

/**
 * Builds a Linear issue node as the bond's selection returns it.
 * @param overrides - Fields to replace.
 * @returns The issue node.
 */
export const issueNode = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: ISSUE_ID,
  identifier: 'ENG-123',
  title: 'Checkout button does nothing on Safari',
  description: 'Steps to reproduce',
  priority: 2,
  url: 'https://linear.app/acme/issue/ENG-123/checkout-button',
  createdAt: CREATED_AT,
  updatedAt: UPDATED_AT,
  state: { id: STATE_ID, name: 'Todo' },
  team: { id: TEAM_ID },
  project: { id: PROJECT_ID },
  assignee: { id: USER_ID },
  labels: { nodes: [{ name: 'Bug' }, { name: 'Safari' }] },
  ...overrides,
})

/** The PmIssue the default {@link issueNode} maps to. */
export const mappedIssue = {
  id: ISSUE_ID,
  identifier: 'ENG-123',
  title: 'Checkout button does nothing on Safari',
  description: 'Steps to reproduce',
  priority: 2,
  state: 'Todo',
  stateId: STATE_ID,
  teamId: TEAM_ID,
  projectId: PROJECT_ID,
  assigneeId: USER_ID,
  labels: ['Bug', 'Safari'],
  url: 'https://linear.app/acme/issue/ENG-123/checkout-button',
  createdAt: CREATED_AT,
  updatedAt: UPDATED_AT,
}

/**
 * Builds a connection page.
 * @param nodes - The nodes.
 * @param endCursor - The next cursor; omitted on the last page.
 * @returns The connection.
 */
export const connection = (nodes: unknown[], endCursor?: string): Record<string, unknown> => ({
  nodes,
  pageInfo: { hasNextPage: endCursor !== undefined, endCursor: endCursor ?? null },
})

/** One fetch call, decoded. */
export interface RecordedCall {
  /** The full URL. */
  url: string
  /** HTTP method. */
  method: string
  /** The request headers. */
  headers: Headers
  /** The GraphQL document sent. */
  query: string
  /** The GraphQL variables sent. */
  variables: Record<string, unknown>
  /** The raw init. */
  init: RequestInit
}

/**
 * Decodes every fetch call made so far.
 * @returns The calls, in order.
 */
export const recordedCalls = (): RecordedCall[] =>
  mockFetch.mock.calls.map(([input, init = {}]) => {
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : {}
    return {
      url: String(input),
      method: init.method ?? 'GET',
      headers: new Headers(init.headers),
      query: body.query,
      variables: body.variables,
      init,
    }
  })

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
 * Hands a deliberately wrong value to a typed parameter, the way an untyped
 * (JavaScript or `any`-laden) caller would.
 * @param value - The wrong value.
 * @returns The same value, typed as the parameter expects.
 */
export const untyped = <T>(value: unknown): T => value as T

/**
 * Runs a call that must throw and returns what it threw.
 * @param run - The call expected to reject.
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
