/**
 * Tests for the Datadog HTTP client (`submitSeries`, `submitEvent`,
 * `resolveBaseUrl`). `fetch` is stubbed: no network calls.
 *
 * @module
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

import { trackBondFailure } from '@molecule/api-analytics'

import {
  DATADOG_DEFAULT_BASE_URL,
  DATADOG_DEFAULT_SITE,
  DATADOG_EVENTS_PATH,
  DATADOG_SERIES_PATH,
  DatadogApiError,
  resolveBaseUrl,
  submitEvent,
  submitSeries,
} from '../transport.js'
import type { DatadogEvent, DatadogMetricSeries } from '../types.js'

const mockFetch = vi.fn<(input: string | URL | Request, init?: RequestInit) => Promise<Response>>()

/**
 * Builds a JSON `Response` the way Datadog answers.
 * @param status - HTTP status.
 * @param body - JSON body.
 * @returns The response.
 */
const jsonResponse = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })

/**
 * Reads the first request the client made.
 * @returns The URL, init, headers and parsed JSON body of the first fetch call.
 */
const firstRequest = (): {
  url: string
  init: RequestInit | undefined
  headers: Headers
  body: Record<string, unknown>
} => {
  const call = mockFetch.mock.calls[0]
  if (!call) throw new Error('fetch was not called')
  const [input, init] = call
  return {
    url: String(input),
    init,
    headers: new Headers(init?.headers),
    body: JSON.parse(String(init?.body)) as Record<string, unknown>,
  }
}

const SERIES: DatadogMetricSeries[] = [
  {
    metric: 'molecule.health.status',
    type: 3,
    points: [{ timestamp: 1_700_000_000, value: 0 }],
    tags: ['env:test'],
  },
]

const EVENT: DatadogEvent = {
  title: "Health check 'db' is down",
  text: 'ECONNREFUSED',
  alert_type: 'error',
  date_happened: 1_700_000_000,
  tags: ['env:test', 'check_name:db'],
  aggregation_key: 'molecule.health.check:db',
  priority: 'normal',
}

describe('@molecule/api-monitoring-datadog transport', () => {
  const originalEnv = process.env

  beforeEach(() => {
    vi.resetAllMocks()
    vi.stubGlobal('fetch', mockFetch)
    process.env = { ...originalEnv }
    process.env.DD_API_KEY = 'test-dd-api-key'
    delete process.env.DD_SITE
    delete process.env.DD_BASE_URL
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    process.env = originalEnv
  })

  describe('constants', () => {
    it('exports the default site and base URL', () => {
      expect(DATADOG_DEFAULT_SITE).toBe('datadoghq.com')
      expect(DATADOG_DEFAULT_BASE_URL).toBe('https://api.datadoghq.com')
      expect(DATADOG_SERIES_PATH).toBe('/api/v2/series')
      expect(DATADOG_EVENTS_PATH).toBe('/api/v1/events')
    })
  })

  describe('submitSeries', () => {
    it('POSTs the series to /api/v2/series with the DD-API-KEY header', async () => {
      mockFetch.mockResolvedValue(jsonResponse(202, { errors: [] }))

      const result = await submitSeries(SERIES)

      expect(result).toEqual({ status: 202, errors: [] })
      expect(mockFetch).toHaveBeenCalledTimes(1)
      const { url, init, headers, body } = firstRequest()
      expect(url).toBe('https://api.datadoghq.com/api/v2/series')
      expect(init?.method).toBe('POST')
      expect(init?.redirect).toBe('error')
      expect(init?.signal).toBeInstanceOf(AbortSignal)
      expect(headers.get('DD-API-KEY')).toBe('test-dd-api-key')
      expect(headers.get('Content-Type')).toBe('application/json')
      expect(headers.get('Accept')).toBe('application/json')
      expect(headers.get('Authorization')).toBeNull()
      expect(body).toEqual({ series: SERIES })
    })

    it('trims whitespace around DD_API_KEY', async () => {
      process.env.DD_API_KEY = '  test-dd-api-key\n'
      mockFetch.mockResolvedValue(jsonResponse(202, { errors: [] }))

      await submitSeries(SERIES)

      expect(firstRequest().headers.get('DD-API-KEY')).toBe('test-dd-api-key')
    })

    it('returns the errors Datadog lists in an accepted response', async () => {
      mockFetch.mockResolvedValue(
        jsonResponse(202, { errors: ['Point timestamp is too far in the past'] }),
      )

      const result = await submitSeries(SERIES)

      expect(result).toEqual({ status: 202, errors: ['Point timestamp is too far in the past'] })
      expect(trackBondFailure).not.toHaveBeenCalled()
    })

    it('treats an empty 2xx body as accepted with no errors', async () => {
      mockFetch.mockResolvedValue(new Response(null, { status: 202 }))

      await expect(submitSeries(SERIES)).resolves.toEqual({ status: 202, errors: [] })
    })

    it('uses DD_SITE to build https://api.<site>', async () => {
      process.env.DD_SITE = 'datadoghq.eu'
      mockFetch.mockResolvedValue(jsonResponse(202, { errors: [] }))

      await submitSeries(SERIES)

      expect(firstRequest().url).toBe('https://api.datadoghq.eu/api/v2/series')
    })

    it('reads DD_SITE on each call, not at import time', async () => {
      mockFetch.mockResolvedValue(jsonResponse(202, { errors: [] }))
      await submitSeries(SERIES)
      process.env.DD_SITE = 'us5.datadoghq.com'
      mockFetch.mockResolvedValue(jsonResponse(202, { errors: [] }))
      await submitSeries(SERIES)

      expect(String(mockFetch.mock.calls[0]?.[0])).toBe('https://api.datadoghq.com/api/v2/series')
      expect(String(mockFetch.mock.calls[1]?.[0])).toBe(
        'https://api.us5.datadoghq.com/api/v2/series',
      )
    })

    it('uses DD_BASE_URL over DD_SITE and trims trailing slashes', async () => {
      process.env.DD_SITE = 'datadoghq.eu'
      process.env.DD_BASE_URL = 'https://dd-proxy.internal.example.com/datadog//'
      mockFetch.mockResolvedValue(jsonResponse(202, { errors: [] }))

      await submitSeries(SERIES)

      expect(firstRequest().url).toBe('https://dd-proxy.internal.example.com/datadog/api/v2/series')
    })

    it('honors the per-request timeout option', async () => {
      const timeoutSpy = vi.spyOn(AbortSignal, 'timeout')
      mockFetch.mockImplementation(async () => jsonResponse(202, { errors: [] }))

      await submitSeries(SERIES, { timeoutMs: 1234 })
      await submitSeries(SERIES)

      expect(timeoutSpy).toHaveBeenNthCalledWith(1, 1234)
      expect(timeoutSpy).toHaveBeenNthCalledWith(2, 10_000)
      timeoutSpy.mockRestore()
    })
  })

  describe('submitEvent', () => {
    it('POSTs the event to /api/v1/events with the DD-API-KEY header', async () => {
      mockFetch.mockResolvedValue(jsonResponse(202, { status: 'ok', event: { id: 1 } }))

      const result = await submitEvent(EVENT)

      expect(result).toEqual({ status: 202, errors: [] })
      const { url, init, headers, body } = firstRequest()
      expect(url).toBe('https://api.datadoghq.com/api/v1/events')
      expect(init?.method).toBe('POST')
      expect(headers.get('DD-API-KEY')).toBe('test-dd-api-key')
      expect(body).toEqual(EVENT)
    })

    it('uses DD_BASE_URL for events too', async () => {
      process.env.DD_BASE_URL = 'http://localhost:8080'
      mockFetch.mockResolvedValue(jsonResponse(202, { status: 'ok' }))

      await submitEvent(EVENT)

      expect(firstRequest().url).toBe('http://localhost:8080/api/v1/events')
    })
  })

  describe('missing or malformed configuration', () => {
    it('throws a tagged config-missing error naming DD_API_KEY and never calls fetch', async () => {
      delete process.env.DD_API_KEY

      const error = await submitSeries(SERIES).catch((caught: unknown) => caught)

      expect(error).toBeInstanceOf(Error)
      expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
      expect((error as Error).message).toContain('DD_API_KEY')
      expect((error as Error).message).toContain('Datadog metrics export')
      expect(mockFetch).not.toHaveBeenCalled()
      expect(trackBondFailure).not.toHaveBeenCalled()
    })

    it('treats a whitespace-only DD_API_KEY as missing', async () => {
      process.env.DD_API_KEY = '   '

      await expect(submitEvent(EVENT)).rejects.toMatchObject({
        statusCode: 503,
        errorKey: 'config.notConfigured',
      })
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('refuses a DD_API_KEY an HTTP header cannot carry', async () => {
      process.env.DD_API_KEY = 'abc def'

      await expect(submitSeries(SERIES)).rejects.toThrow(TypeError)
      await expect(submitSeries(SERIES)).rejects.toThrow(/DD_API_KEY contains spaces/)
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it.each([
      ['https://app.datadoghq.eu'],
      ['app.datadoghq.com'],
      ['api.datadoghq.com'],
      ['datadoghq.com/'],
      ['localhost'],
    ])('refuses DD_SITE=%s with a TypeError naming DD_SITE', async (site) => {
      process.env.DD_SITE = site

      await expect(submitSeries(SERIES)).rejects.toThrow(/DD_SITE must be a bare Datadog site/)
      expect(mockFetch).not.toHaveBeenCalled()
      expect(trackBondFailure).not.toHaveBeenCalled()
    })

    it('lowercases and trims DD_SITE', () => {
      process.env.DD_SITE = '  US3.DatadogHQ.com '

      expect(resolveBaseUrl()).toBe('https://api.us3.datadoghq.com')
    })

    it('falls back to the default site for an empty DD_SITE', () => {
      process.env.DD_SITE = ''

      expect(resolveBaseUrl()).toBe(DATADOG_DEFAULT_BASE_URL)
    })

    it('refuses a DD_BASE_URL that is not a URL without echoing it', () => {
      process.env.DD_BASE_URL = 'not a url secret-token'

      expect(() => resolveBaseUrl()).toThrow(/DD_BASE_URL is not a valid URL/)
      expect(() => resolveBaseUrl()).not.toThrow(/secret-token/)
    })

    it('refuses a non-http DD_BASE_URL', () => {
      process.env.DD_BASE_URL = 'ftp://datadog.example.com'

      expect(() => resolveBaseUrl()).toThrow(/must start with http:\/\/ or https:\/\//)
    })

    it('refuses a DD_BASE_URL with credentials without echoing them', () => {
      process.env.DD_BASE_URL = 'https://' + 'user:hunter2' + '@proxy.example.com'

      expect(() => resolveBaseUrl()).toThrow(/must not contain credentials/)
      expect(() => resolveBaseUrl()).not.toThrow(/hunter2/)
    })

    it('refuses a DD_BASE_URL that already includes the /api/v2/series path', () => {
      process.env.DD_BASE_URL = 'https://api.datadoghq.com/api/v2/series'

      expect(() => resolveBaseUrl()).toThrow(/remove the \/api\/v\.\.\. path/)
    })
  })

  describe('vendor errors', () => {
    it('throws DatadogApiError for a 403 and reports it to trackBondFailure', async () => {
      mockFetch.mockResolvedValue(jsonResponse(403, { errors: ['Forbidden'] }))

      const error = await submitSeries(SERIES).catch((caught: unknown) => caught)

      expect(error).toBeInstanceOf(DatadogApiError)
      const apiError = error as DatadogApiError
      expect(apiError.name).toBe('DatadogApiError')
      expect(apiError.status).toBe(403)
      expect(apiError.code).toBe('Forbidden')
      expect(apiError.body).toEqual({ errors: ['Forbidden'] })
      expect(apiError.retryable).toBe(false)
      expect(apiError.message).toBe('Datadog API error 403 on POST /api/v2/series: Forbidden')
      // Deliberately untagged so the API middleware answers a generic 500.
      expect(apiError).not.toHaveProperty('statusCode')
      expect(apiError).not.toHaveProperty('errorKey')
      expect(trackBondFailure).toHaveBeenCalledTimes(1)
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'monitoring-datadog',
        operation: 'submitSeries',
        error: { name: 'DatadogHttp403' },
        detail: 'Datadog API error 403 on POST /api/v2/series: Forbidden',
      })
    })

    it('joins every Datadog error message into the message', async () => {
      mockFetch.mockResolvedValue(
        jsonResponse(400, { errors: ['Invalid metric name', 'Invalid point type'] }),
      )

      await expect(submitSeries(SERIES)).rejects.toThrow(
        'Datadog API error 400 on POST /api/v2/series: Invalid metric name; Invalid point type',
      )
    })

    it.each([
      [408, true],
      [413, false],
      [429, true],
      [500, true],
      [503, true],
      [400, false],
    ])('marks a %i answer retryable=%s', async (status, retryable) => {
      mockFetch.mockResolvedValue(jsonResponse(status, { errors: ['x'] }))

      await expect(submitSeries(SERIES)).rejects.toMatchObject({ status, retryable })
    })

    it('reports an event 5xx with the submitEvent operation', async () => {
      mockFetch.mockResolvedValue(jsonResponse(503, { errors: ['Service Unavailable'] }))

      await expect(submitEvent(EVENT)).rejects.toBeInstanceOf(DatadogApiError)
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'monitoring-datadog',
        operation: 'submitEvent',
        error: { name: 'DatadogHttp503' },
        detail: 'Datadog API error 503 on POST /api/v1/events: Service Unavailable',
      })
    })

    it('uses the raw text when the error body is not JSON', async () => {
      mockFetch.mockResolvedValue(new Response('<html>Bad Gateway</html>', { status: 502 }))

      const error = await submitSeries(SERIES).catch((caught: unknown) => caught)

      expect(error).toBeInstanceOf(DatadogApiError)
      expect((error as DatadogApiError).body).toBeUndefined()
      expect((error as DatadogApiError).code).toBeUndefined()
      expect((error as DatadogApiError).message).toBe(
        'Datadog API error 502 on POST /api/v2/series: <html>Bad Gateway</html>',
      )
    })

    it('says "no response body" for an empty error body', async () => {
      mockFetch.mockResolvedValue(new Response('', { status: 500 }))

      await expect(submitSeries(SERIES)).rejects.toThrow(
        'Datadog API error 500 on POST /api/v2/series: no response body',
      )
    })

    it('ignores non-string entries of the errors array', async () => {
      mockFetch.mockResolvedValue(jsonResponse(400, { errors: [42, 'Bad tags', null] }))

      await expect(submitSeries(SERIES)).rejects.toMatchObject({
        code: 'Bad tags',
        body: { errors: ['Bad tags'] },
      })
    })
  })

  describe('network failures', () => {
    it('reports a fetch rejection to trackBondFailure and rethrows it unchanged', async () => {
      const networkError = new TypeError('fetch failed')
      mockFetch.mockRejectedValue(networkError)

      await expect(submitSeries(SERIES)).rejects.toBe(networkError)
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'monitoring-datadog',
        operation: 'submitSeries',
        error: networkError,
      })
    })

    it('reports a request timeout as a network failure', async () => {
      const timeoutError = new DOMException(
        'The operation was aborted due to timeout',
        'TimeoutError',
      )
      mockFetch.mockRejectedValue(timeoutError)

      await expect(submitEvent(EVENT)).rejects.toBe(timeoutError)
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'monitoring-datadog',
        operation: 'submitEvent',
        error: timeoutError,
      })
    })
  })
})
