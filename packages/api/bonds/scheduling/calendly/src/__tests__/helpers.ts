/**
 * Shared test helpers: a recorded global `fetch` mock, a fixed clock and
 * Calendly response builders.
 *
 * @module
 */

import { afterEach, beforeEach, expect, vi } from 'vitest'

/** The mocked global `fetch` the client calls (no SDK — the bond is dependency-free). */
export const mockFetch =
  vi.fn<(input: string | URL | Request, init?: RequestInit) => Promise<Response>>()

/** The instant every test runs at (`Date.now()`). */
export const NOW = '2026-12-17T15:00:00.000Z'

/** The Calendly user the token belongs to. */
export const USER_URI = 'https://api.calendly.com/users/USERAAAAAAAAAAAA'

/** The event type uuid used throughout. */
export const EVENT_TYPE_UUID = 'ETAAAAAAAAAAAAAA'

/** The event type URI used throughout. */
export const EVENT_TYPE_URI = `https://api.calendly.com/event_types/${EVENT_TYPE_UUID}`

/** The scheduled event (booking) uuid used throughout. */
export const EVENT_UUID = 'EVBBBBBBBBBBBBBB'

/** The scheduled event URI used throughout. */
export const EVENT_URI = `https://api.calendly.com/scheduled_events/${EVENT_UUID}`

let tokenCounter = 0

/**
 * The access token the current test runs with. Each test gets its own, so
 * the per-token user cache never carries a lookup from one test into another.
 * @returns The token.
 */
export const testToken = (): string => process.env.CALENDLY_ACCESS_TOKEN ?? ''

/**
 * Restores a clean environment, a fresh fetch mock, a fresh token and the
 * fixed clock around every test of the calling `describe`.
 */
export const useCalendlyTestEnv = (): void => {
  const originalEnv = process.env

  beforeEach(() => {
    vi.resetAllMocks()
    vi.stubGlobal('fetch', mockFetch)
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date(NOW))
    process.env = { ...originalEnv }
    tokenCounter += 1
    process.env.CALENDLY_ACCESS_TOKEN = `eyJ.test-token-${tokenCounter}.sig`
    delete process.env.CALENDLY_BASE_URL
    delete process.env.CALENDLY_USER_URI
    delete process.env.CALENDLY_WEBHOOK_SIGNING_KEY
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    process.env = originalEnv
  })
}

/**
 * Builds a response the way Calendly answers: JSON, or no body at all.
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
 * Builds a single-resource response (`{ resource }`).
 * @param resource - The resource.
 * @param status - HTTP status (default 200).
 * @returns The response.
 */
export const resourceResponse = (resource: unknown, status = 200): Response =>
  jsonResponse(status, { resource })

/**
 * Builds one page of a collection (`{ collection, pagination }`).
 * @param collection - The page's items.
 * @param nextPageToken - The token of the next page, or `null` for the last page.
 * @returns The response.
 */
export const collectionResponse = (
  collection: unknown[],
  nextPageToken: string | null = null,
): Response =>
  jsonResponse(200, {
    collection,
    pagination: {
      count: collection.length,
      next_page: nextPageToken
        ? `https://api.calendly.com/somewhere?count=100&page_token=${nextPageToken}`
        : null,
      previous_page: null,
      next_page_token: nextPageToken,
      previous_page_token: null,
    },
  })

/**
 * Builds Calendly's error body.
 * @param status - HTTP status.
 * @param title - Calendly's error title (e.g. `Invalid Argument`).
 * @param message - Calendly's message.
 * @param details - Calendly's per-parameter details.
 * @param headers - Extra response headers.
 * @returns The error response.
 */
export const errorResponse = (
  status: number,
  title: string,
  message: string,
  details?: { parameter?: string; message: string }[],
  headers: Record<string, string> = {},
): Response => jsonResponse(status, { title, message, ...(details ? { details } : {}) }, headers)

/**
 * Queues responses for the next fetch calls, in order.
 * @param responses - The responses to return.
 */
export const respondWith = (...responses: Response[]): void => {
  for (const response of responses) mockFetch.mockResolvedValueOnce(response)
}

/**
 * Builds a Calendly user (`GET /users/me` resource).
 * @param overrides - Fields to change.
 * @returns The user as Calendly returns it.
 */
export const calendlyUser = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  uri: USER_URI,
  name: 'Ada Lovelace',
  slug: 'ada',
  email: 'ada@example.com',
  scheduling_url: 'https://calendly.com/ada',
  timezone: 'Europe/London',
  avatar_url: null,
  created_at: '2026-01-02T03:04:05.678123Z',
  updated_at: '2026-01-02T03:04:05.678123Z',
  current_organization: 'https://api.calendly.com/organizations/ORGAAAAAAAAAAAAA',
  resource_type: 'User',
  locale: 'en',
  ...overrides,
})

/**
 * Builds a Calendly event type (`EventType`).
 * @param overrides - Fields to change.
 * @returns The event type as Calendly returns it.
 */
export const calendlyEventType = (
  overrides: Record<string, unknown> = {},
): Record<string, unknown> => ({
  uri: EVENT_TYPE_URI,
  name: 'Intro call',
  active: true,
  admin_managed: false,
  booking_method: 'instant',
  color: '#fff200',
  created_at: '2026-01-02T03:04:05.678123Z',
  updated_at: '2026-01-02T03:04:05.678123Z',
  custom_questions: [],
  deleted_at: null,
  description_html: '<p>A short first call.</p>',
  description_plain: 'A short first call.',
  duration: 30,
  duration_options: null,
  start_time_increment: 30,
  before_buffer: 0,
  after_buffer: 0,
  internal_note: null,
  is_paid: false,
  kind: 'solo',
  locale: 'en',
  locations: [{ kind: 'zoom_conference' }],
  pooling_type: null,
  position: 0,
  profile: { type: 'User', name: 'Ada Lovelace', owner: USER_URI },
  scheduling_url: 'https://calendly.com/ada/intro-call',
  secret: false,
  slug: 'intro-call',
  type: 'StandardEventType',
  ...overrides,
})

/**
 * Builds a Calendly scheduled event (`Event`).
 * @param overrides - Fields to change.
 * @returns The scheduled event as Calendly returns it.
 */
export const calendlyEvent = (
  overrides: Record<string, unknown> = {},
): Record<string, unknown> => ({
  uri: EVENT_URI,
  name: 'Intro call',
  status: 'active',
  start_time: '2026-12-20T09:00:00.000000Z',
  end_time: '2026-12-20T09:30:00.000000Z',
  event_type: EVENT_TYPE_URI,
  location: {
    type: 'zoom',
    status: 'pushed',
    join_url: 'https://us02web.zoom.us/j/81234567890',
    data: null,
  },
  invitees_counter: { total: 1, active: 1, limit: 1 },
  created_at: '2026-12-17T15:00:00.000000Z',
  updated_at: '2026-12-17T15:00:00.000000Z',
  event_memberships: [{ user: USER_URI, user_email: 'ada@example.com', user_name: 'Ada Lovelace' }],
  event_guests: [],
  calendar_event: null,
  meeting_notes_plain: null,
  ...overrides,
})

/**
 * Builds a Calendly invitee (`Invitee`).
 * @param overrides - Fields to change.
 * @returns The invitee as Calendly returns it.
 */
export const calendlyInvitee = (
  overrides: Record<string, unknown> = {},
): Record<string, unknown> => ({
  uri: `${EVENT_URI}/invitees/INVCCCCCCCCCCCCC`,
  email: 'grace@example.com',
  first_name: null,
  last_name: null,
  name: 'Grace Hopper',
  status: 'active',
  questions_and_answers: [],
  timezone: 'Europe/Rome',
  event: EVENT_URI,
  created_at: '2026-12-17T15:00:00.000000Z',
  updated_at: '2026-12-17T15:00:00.000000Z',
  tracking: {
    utm_campaign: null,
    utm_source: null,
    utm_medium: null,
    utm_content: null,
    utm_term: null,
    salesforce_uuid: null,
  },
  text_reminder_number: null,
  rescheduled: false,
  old_invitee: null,
  new_invitee: null,
  cancel_url: 'https://calendly.com/cancellations/INVCCCCCCCCCCCCC',
  reschedule_url: 'https://calendly.com/reschedulings/INVCCCCCCCCCCCCC',
  routing_form_submission: null,
  payment: null,
  no_show: null,
  reconfirmation: null,
  scheduling_method: 'api',
  invitee_scheduled_by: null,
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
 * The method and path of every fetch call, e.g. `'POST /invitees'`.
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
