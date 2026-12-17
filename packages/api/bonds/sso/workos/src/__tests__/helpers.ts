/**
 * Shared fixtures for the WorkOS SSO bond tests.
 *
 * @module
 */

import { expect, vi } from 'vitest'

/** The global `fetch` stand-in every test installs (the bond has no SDK). */
export const mockFetch =
  vi.fn<(input: string | URL | Request, init?: RequestInit) => Promise<Response>>()

export const API_KEY = 'sk_test_' + 'workos_api_key'
export const CLIENT_ID = 'client_01HTESTCLIENT'

/**
 * Builds a JSON `Response` the way WorkOS answers.
 * @param status - HTTP status.
 * @param body - JSON body.
 * @returns The response.
 */
export const jsonResponse = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })

/**
 * A WorkOS profile object as `POST /sso/token` returns it.
 * @param overrides - Fields to change or add.
 * @returns The profile object.
 */
export const workosProfile = (
  overrides: Record<string, unknown> = {},
): Record<string, unknown> => ({
  object: 'profile',
  id: 'prof_01DMC79VCBZ0NY2099737PSVF1',
  organization_id: 'org_01EHWNCE74X7JSDV0X3SZ3KJNY',
  connection_id: 'conn_01E4ZCR3C56J083X43JQXF3JK5',
  connection_type: 'OktaSAML',
  idp_id: '00u1a0ufowBJlzPlk357',
  email: 'Todd@Example.com ',
  first_name: 'Todd',
  last_name: 'Rundgren',
  name: 'Todd Rundgren',
  role: { slug: 'admin' },
  groups: ['Engineering', 'Admins'],
  custom_attributes: {},
  raw_attributes: { department: 'Engineering', email: 'Todd@Example.com' },
  ...overrides,
})

/**
 * A WorkOS connection object as `GET /connections` returns it.
 * @param overrides - Fields to change or add.
 * @returns The connection object.
 */
export const workosConnection = (
  overrides: Record<string, unknown> = {},
): Record<string, unknown> => ({
  object: 'connection',
  id: 'conn_01E4ZCR3C56J083X43JQXF3JK5',
  organization_id: 'org_01EHWNCE74X7JSDV0X3SZ3KJNY',
  connection_type: 'OktaSAML',
  name: 'Foo Corp',
  state: 'active',
  domains: [
    {
      id: 'conn_domain_01EHWNFTAFCF3CQAE5A9Q0P1YB',
      object: 'connection_domain',
      domain: 'foo-corp.com',
    },
  ],
  created_at: '2021-06-25T19:07:33.155Z',
  updated_at: '2021-06-25T19:07:33.155Z',
  ...overrides,
})

/**
 * A `GET /connections` page.
 * @param data - The connection objects.
 * @param after - The `list_metadata.after` cursor (`null` at the end).
 * @returns The list body.
 */
export const listPage = (
  data: unknown[],
  after: string | null = null,
): Record<string, unknown> => ({
  object: 'list',
  data,
  list_metadata: { before: null, after },
})

/** One recorded fetch call. */
export interface RecordedRequest {
  url: URL
  init: RequestInit
  headers: Headers
}

/**
 * Reads the n-th request the bond made.
 * @param index - The zero-based call index.
 * @returns The parsed URL, init and headers of that call.
 */
export const requestAt = (index: number): RecordedRequest => {
  const [input, init] = mockFetch.mock.calls[index] ?? []
  if (input === undefined || !init) throw new Error(`fetch call ${index} was not made with init`)
  return { url: new URL(String(input)), init, headers: new Headers(init.headers) }
}

/**
 * Reads the single request the bond made.
 * @returns The parsed URL, init and headers of the only fetch call.
 */
export const onlyRequest = (): RecordedRequest => {
  expect(mockFetch).toHaveBeenCalledTimes(1)
  return requestAt(0)
}

/**
 * Runs a call that must throw (or reject) and returns what it threw.
 * @param run - The call expected to fail.
 * @returns The thrown value.
 */
export const failureOf = async (run: () => unknown): Promise<unknown> => {
  try {
    await run()
  } catch (error) {
    return error
  }
  throw new Error('expected the call to fail, but it succeeded')
}
