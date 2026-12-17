/**
 * Shared test helpers: a recorded global `fetch` mock and Klaviyo response builders.
 *
 * @module
 */

import { afterEach, beforeEach, expect, vi } from 'vitest'

/** The mocked global `fetch` the client calls (no SDK — the bond is dependency-free). */
export const mockFetch =
  vi.fn<(input: string | URL | Request, init?: RequestInit) => Promise<Response>>()

/** The private API key every test runs with. */
export const API_KEY = 'pk_' + '0123456789abcdef0123456789abcdef01'

/** Klaviyo's API root. */
export const API_ROOT = 'https://a.klaviyo.com/api'

/** The test contact's email and Klaviyo profile id. */
export const ADA = 'ada@example.com'
export const ADA_ID = '01GDDKASAP8TKDDA2GRZDSVP4H'

/** Klaviyo list ids. */
export const LIST = 'Y6nRLr'
export const OTHER_LIST = 'Xk9Pqa'

/** Request lines of the endpoints, as `callLines()` prints them. */
export const FIND = 'GET /api/profiles'
export const READ = `GET /api/profiles/${ADA_ID}`
export const IMPORT = 'POST /api/profile-import'
export const PATCH = `PATCH /api/profiles/${ADA_ID}`
export const SUBSCRIBE = 'POST /api/profile-subscription-bulk-create-jobs'
export const UNSUBSCRIBE = 'POST /api/profile-subscription-bulk-delete-jobs'
export const DELETE = 'POST /api/data-privacy-deletion-jobs'
export const EVENT = 'POST /api/events'

/**
 * Restores a clean environment, a fresh fetch mock and the test key around
 * every test of the calling `describe`. No default list is configured.
 */
export const useKlaviyoTestEnv = (): void => {
  const originalEnv = process.env

  beforeEach(() => {
    vi.resetAllMocks()
    vi.stubGlobal('fetch', mockFetch)
    process.env = { ...originalEnv }
    process.env.KLAVIYO_API_KEY = API_KEY
    delete process.env.KLAVIYO_LIST_ID
    delete process.env.KLAVIYO_BASE_URL
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    process.env = originalEnv
  })
}

/**
 * Builds a JSON:API response (or one with no body, like a 202 job).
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
        headers: { 'Content-Type': 'application/vnd.api+json', ...headers },
      })

/**
 * Klaviyo's answer to a subscription, deletion or event request.
 * @returns A 202 with no body.
 */
export const accepted = (): Response => jsonResponse(202)

/**
 * Builds Klaviyo's JSON:API error body.
 * @param status - HTTP status.
 * @param code - Klaviyo's error code.
 * @param title - Klaviyo's error title.
 * @param detail - Klaviyo's error detail.
 * @param headers - Extra response headers.
 * @returns The error response.
 */
export const klaviyoError = (
  status: number,
  code: string,
  title: string,
  detail: string,
  headers: Record<string, string> = {},
): Response =>
  jsonResponse(
    status,
    {
      errors: [
        {
          id: 'e4eebb08-b055-4a6f-bb13-c8cb69c9eb94',
          status,
          code,
          title,
          detail,
          source: { pointer: '/data/' },
        },
      ],
    },
    headers,
  )

/** The consent record of a profile that is subscribed to email marketing. */
export const SUBSCRIBED_CONSENT = {
  email: {
    marketing: {
      can_receive_email_marketing: true,
      consent: 'SUBSCRIBED',
      consent_timestamp: '2026-01-02T03:04:05+00:00',
      method: 'API',
      suppression: [],
      list_suppressions: [],
    },
  },
}

/**
 * Builds a consent record.
 * @param marketing - Fields of `subscriptions.email.marketing` to replace.
 * @returns The `subscriptions` attribute.
 */
export const consent = (marketing: Record<string, unknown>): Record<string, unknown> => ({
  email: { marketing: { ...SUBSCRIBED_CONSENT.email.marketing, ...marketing } },
})

/**
 * Builds a profile resource as Klaviyo returns it.
 * @param attributes - Attributes to replace.
 * @param id - The profile id.
 * @returns The profile resource.
 */
export const profile = (
  attributes: Record<string, unknown> = {},
  id = ADA_ID,
): Record<string, unknown> => ({
  type: 'profile',
  id,
  attributes: {
    email: ADA,
    phone_number: null,
    external_id: 'user_42',
    first_name: 'Ada',
    last_name: 'Lovelace',
    organization: null,
    locale: null,
    title: null,
    image: null,
    created: '2026-01-02T03:04:05+00:00',
    updated: '2026-01-02T03:04:05+00:00',
    last_event_date: null,
    location: {
      address1: null,
      address2: null,
      city: null,
      country: null,
      latitude: null,
      longitude: null,
      region: null,
      zip: null,
      timezone: null,
      ip: null,
    },
    properties: { plan: 'pro', tags: ['signup-2026'] },
    ...attributes,
  },
  links: { self: `${API_ROOT}/profiles/${id}/` },
})

/**
 * Klaviyo's answer to `GET /profiles?filter=…`.
 * @param profiles - The profiles found.
 * @returns The response.
 */
export const found = (...profiles: Record<string, unknown>[]): Response =>
  jsonResponse(200, { data: profiles, links: { self: `${API_ROOT}/profiles/`, next: null } })

/**
 * Klaviyo's answer to `GET /profiles?filter=…` that finds nobody.
 * @returns The response.
 */
export const nobody = (): Response => found()

/**
 * Klaviyo's answer for one profile (`GET /profiles/{id}`, `POST /profile-import`).
 * @param status - HTTP status (`201` when the import created the profile).
 * @param resource - The profile resource.
 * @returns The response.
 */
export const single = (status: number, resource: Record<string, unknown>): Response =>
  jsonResponse(status, { data: resource, links: { self: `${API_ROOT}/profiles/` } })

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
  /** The decoded query parameters. */
  query: Record<string, string>
  /** The raw query string, without the `?`. */
  search: string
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
      search: url.search.slice(1),
      headers: new Headers(init.headers),
      body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined,
      init,
    }
  })

/**
 * The method and path of every fetch call, e.g. `'GET /api/profiles'`.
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
 * The body Klaviyo's subscription jobs expect for one email.
 * @param kind - `'create'` (subscribe) or `'delete'` (unsubscribe).
 * @param email - The email.
 * @param listId - The list the job names, if any.
 * @returns The JSON:API body.
 */
export const consentJobBody = (
  kind: 'create' | 'delete',
  email: string,
  listId?: string,
): Record<string, unknown> => ({
  data: {
    type: `profile-subscription-bulk-${kind}-job`,
    attributes: {
      profiles: {
        data: [
          {
            type: 'profile',
            attributes: {
              email,
              subscriptions: {
                email: {
                  marketing: { consent: kind === 'create' ? 'SUBSCRIBED' : 'UNSUBSCRIBED' },
                },
              },
            },
          },
        ],
      },
    },
    ...(listId === undefined
      ? {}
      : { relationships: { list: { data: { type: 'list', id: listId } } } }),
  },
})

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
