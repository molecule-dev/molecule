/**
 * Tests for the Cal.com HTTP client: auth, versions, URLs, error mapping and telemetry.
 *
 * @module
 */

import { describe, expect, it, vi } from 'vitest'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

import { trackBondFailure } from '@molecule/api-analytics'

import {
  CALCOM_API_VERSIONS,
  CALCOM_DEFAULT_BASE_URL,
  CALCOM_TIMEOUT_MS,
  CalcomApiError,
  calcomRequest,
} from '../index.js'
import {
  API_KEY,
  callAt,
  errorResponse,
  jsonResponse,
  mockFetch,
  rejectionOf,
  respondWith,
  successResponse,
  useCalcomTestEnv,
} from './helpers.js'

const get = (operation = 'op', extra: Partial<Parameters<typeof calcomRequest>[0]> = {}) =>
  calcomRequest({
    operation,
    method: 'GET',
    path: '/bookings/bk_1',
    apiVersion: CALCOM_API_VERSIONS.bookings,
    ...extra,
  })

describe('calcomRequest', () => {
  useCalcomTestEnv()

  describe('request', () => {
    it('sends the bearer key, the API version, refuses redirects and sets a timeout signal', async () => {
      respondWith(successResponse({}))

      await get()

      const call = callAt(0)
      expect(`${call.url.origin}${call.path}`).toBe(`${CALCOM_DEFAULT_BASE_URL}/bookings/bk_1`)
      expect(call.method).toBe('GET')
      expect(call.headers.get('authorization')).toBe(`Bearer ${API_KEY}`)
      expect(call.headers.get('cal-api-version')).toBe('2024-08-13')
      expect(call.headers.get('accept')).toBe('application/json')
      expect(call.init.redirect).toBe('error')
      expect(call.init.signal).toBeInstanceOf(AbortSignal)
    })

    it('pins each endpoint family to the cal-api-version Cal.com documents for it', () => {
      expect(CALCOM_API_VERSIONS).toEqual({
        bookings: '2024-08-13',
        slots: '2024-09-04',
        eventTypes: '2026-06-12',
      })
      expect(CALCOM_DEFAULT_BASE_URL).toBe('https://api.cal.com/v2')
    })

    it('sends a JSON body with a JSON content type only when there is a body', async () => {
      respondWith(successResponse({}), successResponse({}, 201))

      await get()
      await calcomRequest({
        operation: 'op',
        method: 'POST',
        path: '/bookings',
        apiVersion: CALCOM_API_VERSIONS.bookings,
        body: { start: '2026-12-20T08:00:00.000Z' },
      })

      expect(callAt(0).headers.has('content-type')).toBe(false)
      expect(callAt(0).init.body).toBeUndefined()
      expect(callAt(1).headers.get('content-type')).toBe('application/json')
      expect(callAt(1).body).toEqual({ start: '2026-12-20T08:00:00.000Z' })
    })

    it('encodes query parameters and leaves undefined ones out', async () => {
      respondWith(successResponse({}))

      await get('op', {
        path: '/slots',
        query: { eventTypeId: '42', timeZone: undefined, q: 'a&b=c' },
      })

      expect(callAt(0).query).toEqual({ eventTypeId: '42', q: 'a&b=c' })
    })

    it('honors CALCOM_BASE_URL (with its /v2 path) and trims trailing slashes', async () => {
      process.env.CALCOM_BASE_URL = 'https://cal.example.com/api/v2//'
      respondWith(successResponse({}))

      await get()

      expect(String(mockFetch.mock.calls[0]?.[0])).toBe(
        'https://cal.example.com/api/v2/bookings/bk_1',
      )
    })

    it('reads the key and base URL on each call, not at import time', async () => {
      respondWith(successResponse({}), successResponse({}))

      await get()
      process.env.CALCOM_API_KEY = 'cal_live_rotated'
      process.env.CALCOM_BASE_URL = 'https://proxy.example.com/v2'
      await get()

      expect(callAt(1).headers.get('authorization')).toBe('Bearer cal_live_rotated')
      expect(callAt(1).url.origin).toBe('https://proxy.example.com')
    })

    it('returns the status, parsed body and raw text of a 2xx response', async () => {
      respondWith(successResponse({ uid: 'bk_1' }, 201))

      await expect(get()).resolves.toEqual({
        status: 201,
        body: { status: 'success', data: { uid: 'bk_1' } },
        text: '{"status":"success","data":{"uid":"bk_1"}}',
      })
    })

    it('returns an empty body as undefined', async () => {
      respondWith(jsonResponse(204))

      await expect(get()).resolves.toEqual({ status: 204, body: undefined, text: '' })
    })

    it('hands an accepted non-2xx status back without reporting it', async () => {
      respondWith(errorResponse(404, 'NotFoundException', 'Booking not found'))

      const response = await get('getBooking', { accept: [404] })

      expect(response.status).toBe(404)
      expect(trackBondFailure).not.toHaveBeenCalled()
    })
  })

  describe('missing key', () => {
    it('throws the tagged config-missing error naming CALCOM_API_KEY without calling Cal.com', async () => {
      delete process.env.CALCOM_API_KEY

      const error = await rejectionOf(() => get())

      expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
      expect((error as Error).message).toContain('CALCOM_API_KEY')
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('treats an empty key as missing', async () => {
      process.env.CALCOM_API_KEY = ''

      await expect(get()).rejects.toMatchObject({ errorKey: 'config.notConfigured' })
      expect(mockFetch).not.toHaveBeenCalled()
    })
  })

  describe('failures', () => {
    it('throws CalcomApiError with status, code and operation, and tracks it', async () => {
      respondWith(errorResponse(429, 'ThrottlerException', 'Too many requests'))

      const error = await rejectionOf(() => get('createBooking'))

      expect(error).toBeInstanceOf(CalcomApiError)
      expect(error).toMatchObject({
        name: 'CalcomApiError',
        status: 429,
        code: 'ThrottlerException',
        operation: 'createBooking',
      })
      expect((error as Error).message).toBe(
        'Cal.com API error 429 (ThrottlerException) during createBooking: Too many requests',
      )
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'scheduling-calcom',
        operation: 'createBooking',
        error: { name: 'CalcomHttp429' },
        detail: 'ThrottlerException',
      })
    })

    it('is not tagged with statusCode or errorKey (the API answers its generic 500)', async () => {
      respondWith(errorResponse(400, 'BadRequestException', 'start must be a valid ISO 8601 date'))

      const error = await rejectionOf(() => get())

      expect(error).not.toHaveProperty('statusCode')
      expect(error).not.toHaveProperty('errorKey')
    })

    it('never sends the API key or Cal.com message text to telemetry', async () => {
      respondWith(errorResponse(400, 'BadRequestException', 'grace@example.com is already booked'))

      await rejectionOf(() => get())

      const reported = JSON.stringify(vi.mocked(trackBondFailure).mock.calls)
      expect(reported).not.toContain(API_KEY)
      expect(reported).not.toContain('grace@example.com')
    })

    it('reads a top-level message when the body has no error object', async () => {
      respondWith(jsonResponse(401, { message: 'Invalid API key' }))

      const error = await rejectionOf(() => get())

      expect(error).toMatchObject({ status: 401, code: undefined })
      expect((error as Error).message).toBe('Cal.com API error 401 during op: Invalid API key')
    })

    it('truncates a long Cal.com message to 300 characters', async () => {
      respondWith(errorResponse(400, 'BadRequestException', 'x'.repeat(1000)))

      const error = await rejectionOf(() => get())

      expect((error as Error).message).toBe(
        `Cal.com API error 400 (BadRequestException) during op: ${'x'.repeat(300)}`,
      )
    })

    it('keeps the start of a non-JSON error body and reports no code', async () => {
      respondWith(new Response('<html>502 Bad Gateway</html>', { status: 502 }))

      const error = await rejectionOf(() => get())

      expect(error).toMatchObject({
        status: 502,
        code: undefined,
        body: '<html>502 Bad Gateway</html>',
      })
      expect((error as Error).message).toBe('Cal.com API error 502 during op')
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'scheduling-calcom',
        operation: 'op',
        error: { name: 'CalcomHttp502' },
      })
    })

    it('throws a non-2xx status the call did not list in accept', async () => {
      respondWith(errorResponse(404, 'NotFoundException', 'Booking not found'))

      await expect(get('op', { accept: [409] })).rejects.toMatchObject({
        status: 404,
        code: 'NotFoundException',
      })
    })

    it('throws CalcomApiError for a network failure and tracks it', async () => {
      const cause = new TypeError('fetch failed')
      mockFetch.mockRejectedValueOnce(cause)

      const error = await rejectionOf(() => get('getBooking'))

      expect(error).toBeInstanceOf(CalcomApiError)
      expect(error).toMatchObject({ status: undefined, cause })
      expect((error as Error).message).toBe(
        'Cal.com getBooking request failed before a response arrived',
      )
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'scheduling-calcom',
        operation: 'getBooking',
        error: { name: 'CalcomNetworkError' },
      })
    })

    it('throws CalcomApiError for a timeout and tracks it as one', async () => {
      mockFetch.mockRejectedValueOnce(new DOMException('The operation timed out.', 'TimeoutError'))

      const error = await rejectionOf(() => get())

      expect((error as Error).message).toBe(`Cal.com op timed out after ${CALCOM_TIMEOUT_MS} ms`)
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'scheduling-calcom',
        operation: 'op',
        error: { name: 'CalcomTimeout' },
      })
    })

    it('throws CalcomApiError for a redirect refused by fetch', async () => {
      mockFetch.mockRejectedValueOnce(new TypeError('unexpected redirect'))

      await expect(get()).rejects.toBeInstanceOf(CalcomApiError)
    })
  })
})
