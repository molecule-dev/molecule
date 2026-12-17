/**
 * Shared fixtures for the Google Meet bond tests: a mocked `fetch`, response builders,
 * and a Calendar event with a Meet link.
 *
 * @module
 */

import { vi } from 'vitest'

/** The mocked global `fetch` every test stubs in. */
export const mockFetch = vi.fn<typeof fetch>()

/** A fixed clock for deterministic request payloads and token expiry. */
export const NOW = Date.parse('2027-01-10T12:00:00.000Z')

/** The access token the default token response returns. */
export const ACCESS_TOKEN = 'ya29.test-access-token'

/** The Meet link of {@link meetEvent}. */
export const MEET_URL = 'https://meet.google.com/abc-defg-hij'

/**
 * Builds a JSON response the way Google answers.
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
 * Builds a `204 No Content` response.
 * @returns The response.
 */
export const noContent = (): Response => new Response(null, { status: 204 })

/**
 * Builds a Calendar API error response.
 * @param status - HTTP status.
 * @param reason - `errors[0].reason`.
 * @param message - Error message.
 * @param canonical - Canonical status (`NOT_FOUND`, …).
 * @returns The response.
 */
export const calendarError = (
  status: number,
  reason: string,
  message: string,
  canonical: string,
): Response =>
  jsonResponse(status, {
    error: {
      code: status,
      message,
      errors: [{ domain: 'global', reason, message }],
      status: canonical,
    },
  })

/**
 * Queues a successful OAuth token response.
 * @param token - Access token to return.
 * @param expiresIn - `expires_in` seconds.
 */
export const queueToken = (token = ACCESS_TOKEN, expiresIn = 3599): void => {
  mockFetch.mockResolvedValueOnce(
    jsonResponse(200, { access_token: token, expires_in: expiresIn, token_type: 'Bearer' }),
  )
}

/** One request the code under test sent. */
export interface SentRequest {
  url: string
  method: string
  headers: Headers
  body: string | undefined
  redirect: RequestRedirect | undefined
}

/**
 * Reads the Nth request sent through the mocked `fetch`.
 * @param index - Zero-based call index.
 * @returns The request.
 */
export const sent = (index: number): SentRequest => {
  const call = mockFetch.mock.calls[index]
  if (!call) throw new Error(`fetch call ${index} was not made`)
  const [input, init] = call
  return {
    url: String(input),
    method: init?.method ?? 'GET',
    headers: new Headers(init?.headers),
    body: typeof init?.body === 'string' ? init.body : undefined,
    redirect: init?.redirect,
  }
}

/**
 * Parses the JSON body of the Nth request.
 * @param index - Zero-based call index.
 * @returns The parsed body.
 */
export const sentJson = (index: number): Record<string, unknown> =>
  JSON.parse(sent(index).body ?? 'null') as Record<string, unknown>

/**
 * Parses the form body of the Nth request.
 * @param index - Zero-based call index.
 * @returns The form fields.
 */
export const sentForm = (index: number): URLSearchParams => new URLSearchParams(sent(index).body)

/**
 * A Calendar event carrying a Google Meet conference.
 * @param overrides - Fields to replace.
 * @returns The event.
 */
export const meetEvent = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  kind: 'calendar#event',
  id: 'evt123',
  status: 'confirmed',
  htmlLink: 'https://www.google.com/calendar/event?eid=ZXZ0MTIz',
  summary: 'Quarterly review',
  description: 'Numbers and plans',
  start: { dateTime: '2027-01-15T12:00:00-05:00', timeZone: 'America/New_York' },
  end: { dateTime: '2027-01-15T12:45:00-05:00', timeZone: 'America/New_York' },
  hangoutLink: MEET_URL,
  conferenceData: {
    conferenceId: 'abc-defg-hij',
    conferenceSolution: { key: { type: 'hangoutsMeet' }, name: 'Google Meet' },
    entryPoints: [
      { entryPointType: 'video', uri: MEET_URL, label: 'meet.google.com/abc-defg-hij' },
      { entryPointType: 'phone', uri: 'tel:+1-555-0100', pin: '123456' },
    ],
    createRequest: { requestId: 'req-1', status: { statusCode: 'success' } },
  },
  extendedProperties: { private: { moleculeMeetingType: 'scheduled' } },
  ...overrides,
})
