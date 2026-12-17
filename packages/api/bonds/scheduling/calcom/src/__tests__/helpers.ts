/**
 * Shared test helpers: a recorded global `fetch` mock and Cal.com response builders.
 *
 * @module
 */

import { afterEach, beforeEach, expect, vi } from 'vitest'

/** The mocked global `fetch` the client calls (no SDK — the bond is dependency-free). */
export const mockFetch =
  vi.fn<(input: string | URL | Request, init?: RequestInit) => Promise<Response>>()

/** The API key every test runs with. */
export const API_KEY = 'cal_test_' + '0123456789abcdef0123456789abcdef'

/**
 * Restores a clean environment, a fresh fetch mock and the test key around
 * every test of the calling `describe`.
 */
export const useCalcomTestEnv = (): void => {
  const originalEnv = process.env

  beforeEach(() => {
    vi.resetAllMocks()
    vi.stubGlobal('fetch', mockFetch)
    process.env = { ...originalEnv }
    process.env.CALCOM_API_KEY = API_KEY
    delete process.env.CALCOM_BASE_URL
    delete process.env.CALCOM_WEBHOOK_SECRET
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    process.env = originalEnv
  })
}

/**
 * Builds a response the way Cal.com answers: JSON, or no body at all.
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
 * Builds Cal.com's success envelope.
 * @param data - The `data` field.
 * @param status - HTTP status (default 200).
 * @returns The response.
 */
export const successResponse = (data: unknown, status = 200): Response =>
  jsonResponse(status, { status: 'success', data })

/**
 * Builds Cal.com's error body.
 * @param status - HTTP status.
 * @param code - Cal.com's error code (e.g. `BadRequestException`).
 * @param message - Cal.com's message.
 * @returns The error response.
 */
export const errorResponse = (status: number, code: string, message: string): Response =>
  jsonResponse(status, {
    status: 'error',
    timestamp: '2026-12-17T15:00:00.000Z',
    path: '/v2/bookings',
    error: { code, message, details: {} },
  })

/**
 * Queues responses for the next fetch calls, in order.
 * @param responses - The responses to return.
 */
export const respondWith = (...responses: Response[]): void => {
  for (const response of responses) mockFetch.mockResolvedValueOnce(response)
}

/**
 * Builds a Cal.com booking (`BookingOutput_2024_08_13`).
 * @param overrides - Fields to change.
 * @returns The booking as Cal.com returns it.
 */
export const calcomBooking = (
  overrides: Record<string, unknown> = {},
): Record<string, unknown> => ({
  id: 9001,
  uid: 'bk_7Yt2s9QfZx',
  title: 'Intro call between Ada Lovelace and Grace Hopper',
  description: '',
  hosts: [
    {
      id: 1,
      uuid: '3f2504e0-4f89-41d3-9a0c-0305e82c3301',
      name: 'Ada Lovelace',
      email: 'ada@example.com',
      displayEmail: 'ada@example.com',
      username: 'ada',
      timeZone: 'Europe/London',
    },
  ],
  status: 'accepted',
  start: '2026-12-20T08:00:00.000Z',
  end: '2026-12-20T08:30:00.000Z',
  duration: 30,
  eventTypeId: 42,
  eventType: { id: 42, slug: 'intro-call' },
  meetingUrl: 'https://app.cal.com/video/bk_7Yt2s9QfZx',
  location: 'https://app.cal.com/video/bk_7Yt2s9QfZx',
  absentHost: false,
  createdAt: '2026-12-17T15:00:00.000Z',
  updatedAt: null,
  metadata: { orderId: 'ord_123' },
  attendees: [
    {
      name: 'Grace Hopper',
      email: 'grace@example.com',
      displayEmail: 'grace@example.com',
      timeZone: 'Europe/Rome',
      language: 'it',
      absent: false,
    },
  ],
  guests: [],
  bookingFieldsResponses: {},
  ...overrides,
})

/**
 * Builds a Cal.com event type (`EventTypeOutput`).
 * @param overrides - Fields to change.
 * @returns The event type as Cal.com returns it.
 */
export const calcomEventType = (
  overrides: Record<string, unknown> = {},
): Record<string, unknown> => ({
  id: 42,
  lengthInMinutes: 30,
  title: 'Intro call',
  slug: 'intro-call',
  description: 'A short first call.',
  locations: [{ type: 'integration', integration: 'cal-video' }],
  hidden: false,
  ownerId: 1,
  users: [],
  bookingUrl: 'https://cal.com/ada/intro-call',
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
 * The method and path of every fetch call, e.g. `'POST /v2/bookings'`.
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
