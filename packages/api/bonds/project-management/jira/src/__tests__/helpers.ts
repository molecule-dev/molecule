/**
 * Shared test helpers: a recorded global `fetch` mock and Jira response builders.
 *
 * @module
 */

import { afterEach, beforeEach, expect, vi } from 'vitest'

/** The mocked global `fetch` the client calls (no SDK — the bond is dependency-free). */
export const mockFetch =
  vi.fn<(input: string | URL | Request, init?: RequestInit) => Promise<Response>>()

/** The configuration every test runs with. */
export const DOMAIN = 'acme.atlassian.net'
export const EMAIL = 'bot@acme.com'
export const API_TOKEN = 'ATATT3x' + 'FfGF0TESTTOKEN000000000000'
export const BASE = `https://${DOMAIN}/rest/api/3`
export const SITE = `https://${DOMAIN}`

/** The Basic auth header the test configuration produces. */
export const BASIC_AUTH = `Basic ${Buffer.from(`${EMAIL}:${API_TOKEN}`).toString('base64')}`

/** Fixture ids (Jira ids are numeric strings; account ids are opaque). */
export const TEAM_ID = '10000'
export const TEAM_ID_2 = '10001'
export const EPIC_ID = '10100'
export const ISSUE_ID = '10042'
export const STATE_ID = '10010'
export const DONE_STATE_ID = '10011'
export const ACCOUNT_ID = '5b10a2844c20165700ede21g'
export const COMMENT_ID = '20000'
export const TASK_TYPE_ID = '10003'
export const BUG_TYPE_ID = '10004'
export const EPIC_TYPE_ID = '10005'
export const SUBTASK_TYPE_ID = '10006'

/** Timestamps as Jira reports them, and as the bond maps them. */
export const CREATED = '2026-12-01T10:00:00.000+0000'
export const UPDATED = '2026-12-17T15:00:00.000+0100'
export const CREATED_AT = '2026-12-01T10:00:00.000Z'
export const UPDATED_AT = '2026-12-17T14:00:00.000Z'

/**
 * Restores a clean environment, a fresh fetch mock and the test configuration
 * around every test of the calling `describe`.
 */
export const useJiraTestEnv = (): void => {
  const originalEnv = process.env

  beforeEach(() => {
    vi.resetAllMocks()
    vi.stubGlobal('fetch', mockFetch)
    process.env = { ...originalEnv }
    process.env.JIRA_DOMAIN = DOMAIN
    process.env.JIRA_EMAIL = EMAIL
    process.env.JIRA_API_TOKEN = API_TOKEN
    delete process.env.JIRA_BASE_URL
    delete process.env.JIRA_WEBHOOK_SECRET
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
 * Builds an empty response (Jira answers 204 to edits, transitions and deletes).
 * @param status - HTTP status.
 * @returns The response.
 */
export const emptyResponse = (status = 204): Response => new Response(null, { status })

/**
 * Builds Jira's error answer.
 * @param status - HTTP status.
 * @param errorMessages - The `errorMessages` list.
 * @param errors - The per-field `errors`.
 * @param headers - Extra headers.
 * @returns The response.
 */
export const errorResponse = (
  status: number,
  errorMessages: string[] = [],
  errors: Record<string, string> = {},
  headers: Record<string, string> = {},
): Response => jsonResponse(status, { errorMessages, errors }, headers)

/** Jira's 404 answer for an issue that does not exist (or cannot be seen). */
export const issueNotFound = (): Response =>
  errorResponse(404, ['Issue does not exist or you do not have permission to see it.'])

/**
 * Queues responses for the next fetch calls, in order.
 * @param responses - The responses to return.
 */
export const respondWith = (...responses: Response[]): void => {
  for (const response of responses) mockFetch.mockResolvedValueOnce(response)
}

/**
 * Builds an ADF document of one paragraph per string.
 * @param paragraphs - The paragraph texts.
 * @returns The document.
 */
export const adfDoc = (...paragraphs: string[]): Record<string, unknown> => ({
  type: 'doc',
  version: 1,
  content: paragraphs.map((text) => ({ type: 'paragraph', content: [{ type: 'text', text }] })),
})

/**
 * Builds a Jira issue as the bond's field selection returns it.
 * @param fieldOverrides - Fields to replace.
 * @param overrides - Top-level properties to replace.
 * @returns The issue.
 */
export const issueNode = (
  fieldOverrides: Record<string, unknown> = {},
  overrides: Record<string, unknown> = {},
): Record<string, unknown> => ({
  id: ISSUE_ID,
  key: 'ENG-123',
  self: `${BASE}/issue/${ISSUE_ID}`,
  fields: {
    summary: 'Checkout button does nothing on Safari',
    description: adfDoc('Steps to reproduce'),
    priority: { id: '2', name: 'High' },
    status: { id: STATE_ID, name: 'To Do' },
    project: { id: TEAM_ID, key: 'ENG', name: 'Engineering' },
    parent: {
      id: EPIC_ID,
      key: 'ENG-1',
      fields: {
        summary: 'Checkout revamp',
        issuetype: { id: EPIC_TYPE_ID, name: 'Epic', hierarchyLevel: 1, subtask: false },
      },
    },
    assignee: { accountId: ACCOUNT_ID, displayName: 'Mia Krystof' },
    labels: ['bug', 'safari'],
    created: CREATED,
    updated: UPDATED,
    issuetype: { id: TASK_TYPE_ID, name: 'Task', hierarchyLevel: 0, subtask: false },
    ...fieldOverrides,
  },
  ...overrides,
})

/** The PmIssue the default {@link issueNode} maps to. */
export const mappedIssue = {
  id: ISSUE_ID,
  identifier: 'ENG-123',
  title: 'Checkout button does nothing on Safari',
  description: 'Steps to reproduce',
  priority: 2,
  state: 'To Do',
  stateId: STATE_ID,
  teamId: TEAM_ID,
  projectId: EPIC_ID,
  assigneeId: ACCOUNT_ID,
  labels: ['bug', 'safari'],
  url: `${SITE}/browse/ENG-123`,
  createdAt: CREATED_AT,
  updatedAt: UPDATED_AT,
}

/**
 * Builds a Jira project with its issue types, as `GET /project/{id}` returns it.
 * @param issueTypes - The project's issue types.
 * @returns The project.
 */
export const projectNode = (
  issueTypes: unknown[] = [
    { id: BUG_TYPE_ID, name: 'Bug', hierarchyLevel: 0, subtask: false },
    { id: TASK_TYPE_ID, name: 'Task', hierarchyLevel: 0, subtask: false },
    { id: EPIC_TYPE_ID, name: 'Epic', hierarchyLevel: 1, subtask: false },
    { id: SUBTASK_TYPE_ID, name: 'Subtask', hierarchyLevel: -1, subtask: true },
  ],
): Record<string, unknown> => ({ id: TEAM_ID, key: 'ENG', name: 'Engineering', issueTypes })

/**
 * Builds a search page.
 * @param issues - The issues.
 * @param nextPageToken - The next token; omitted on the last page.
 * @returns The response body.
 */
export const searchPage = (issues: unknown[], nextPageToken?: string): Record<string, unknown> =>
  nextPageToken === undefined ? { issues, isLast: true } : { issues, nextPageToken, isLast: false }

/** One fetch call, decoded. */
export interface RecordedCall {
  /** The full URL. */
  url: string
  /** The URL's path (without the query). */
  path: string
  /** The URL's query parameters. */
  query: URLSearchParams
  /** HTTP method. */
  method: string
  /** The request headers. */
  headers: Headers
  /** The parsed JSON body, when one was sent. */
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
      url: String(input),
      path: url.pathname,
      query: url.searchParams,
      method: init.method ?? 'GET',
      headers: new Headers(init.headers),
      body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined,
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
 * Lists every call as `METHOD /path`, for asserting the call sequence.
 * @returns The calls.
 */
export const callLines = (): string[] =>
  recordedCalls().map((call) => `${call.method} ${call.path}`)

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
