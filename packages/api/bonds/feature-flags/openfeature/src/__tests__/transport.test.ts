/**
 * Tests for the OFREP HTTP client: configuration, auth, vendor errors, rate
 * limits and bulk result revalidation.
 *
 * @module
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

import { trackBondFailure } from '@molecule/api-analytics'

import { createProvider } from '../provider.js'
import {
  createClient,
  OPENFEATURE_MAX_RETRY_AFTER_MS,
  OpenFeatureApiError,
  OpenFeatureConfigError,
} from '../transport.js'

// Mock the global fetch the client uses (no SDK — the bond is dependency-free).
const mockFetch = vi.fn<(input: string | URL | Request, init?: RequestInit) => Promise<Response>>()
const mockTrack = vi.mocked(trackBondFailure)

const BASE = 'https://flags.example.com'
const BOND = 'feature-flags-openfeature'
const NOW = Date.parse('2026-01-01T00:00:00Z')

/**
 * Builds a JSON `Response` the way an OFREP backend answers.
 * @param status - HTTP status.
 * @param body - JSON body.
 * @param headers - Extra response headers.
 * @returns The response.
 */
const jsonResponse = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  })

/**
 * Reads one request the client made.
 * @param index - Which fetch call.
 * @returns Its URL, init, headers and parsed JSON body.
 */
const requestAt = (index = 0) => {
  const call = mockFetch.mock.calls[index]
  if (!call) throw new Error(`fetch call ${index} was not made`)
  const [input, init] = call
  return {
    url: String(input),
    init,
    headers: new Headers(init?.headers),
    body: JSON.parse(String(init?.body)) as Record<string, unknown>,
  }
}

/**
 * Resolves with what a promise rejects with.
 * @param promise - The promise expected to reject.
 * @returns The rejection.
 */
const rejectionOf = async (promise: Promise<unknown>): Promise<unknown> => {
  try {
    await promise
  } catch (error) {
    return error
  }
  throw new Error('expected the promise to reject')
}

/**
 * Asserts a rejection is an `OpenFeatureApiError` and narrows it.
 * @param caught - The rejection.
 * @returns The same value, typed.
 */
const asApiError = (caught: unknown): OpenFeatureApiError => {
  expect(caught).toBeInstanceOf(OpenFeatureApiError)
  if (!(caught instanceof OpenFeatureApiError)) throw new Error('unreachable')
  return caught
}

describe('OFREP client', () => {
  const originalEnv = process.env

  beforeEach(() => {
    vi.resetAllMocks()
    vi.stubGlobal('fetch', mockFetch)
    process.env = { ...originalEnv }
    process.env.OPENFEATURE_BASE_URL = BASE
    delete process.env.OPENFEATURE_API_KEY
    delete process.env.OPENFEATURE_AUTH_SCHEME
    delete process.env.OFREP_BASE_URL
    delete process.env.OFREP_API_KEY
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    process.env = originalEnv
  })

  describe('raw evaluations', () => {
    it('evaluateFlag returns the raw value, variant, reason and metadata', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse(200, {
          key: 'theme-color',
          value: 'blue',
          reason: 'SPLIT',
          variant: 'b',
          metadata: { team: 'web', weight: 50 },
          unknownField: 'ignored',
        }),
      )

      const evaluation = await createClient().evaluateFlag('theme-color', {
        targetingKey: 'user-1',
        country: 'CA',
      })

      expect(evaluation).toEqual({
        key: 'theme-color',
        value: 'blue',
        reason: 'SPLIT',
        variant: 'b',
        metadata: { team: 'web', weight: 50 },
      })
      expect(requestAt().url).toBe(`${BASE}/ofrep/v1/evaluate/flags/theme-color`)
      expect(requestAt().body).toEqual({ context: { targetingKey: 'user-1', country: 'CA' } })
    })

    it('evaluateFlag uses the requested key when the response names none', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(200, { value: 7 }))

      expect(await createClient().evaluateFlag('max-items')).toEqual({ key: 'max-items', value: 7 })
    })

    it('evaluateFlag resolves an unknown flag as a FLAG_NOT_FOUND evaluation', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse(404, { key: 'nope', errorCode: 'FLAG_NOT_FOUND', errorDetails: 'not found' }),
      )

      expect(await createClient().evaluateFlag('nope')).toEqual({
        key: 'nope',
        errorCode: 'FLAG_NOT_FOUND',
        errorDetails: 'not found',
      })
    })

    it('evaluateFlag resolves an empty key as FLAG_NOT_FOUND without a request', async () => {
      expect(await createClient().evaluateFlag('')).toEqual({
        key: '',
        errorCode: 'FLAG_NOT_FOUND',
        errorDetails: 'The flag key is empty.',
      })
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('evaluateFlags returns every evaluation, failed ones included', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse(200, {
          flags: [
            { key: 'a', value: true, reason: 'STATIC' },
            { key: 'b', errorCode: 'GENERAL', errorDetails: 'boom' },
          ],
        }),
      )

      expect(await createClient().evaluateFlags()).toEqual([
        { key: 'a', value: true, reason: 'STATIC' },
        { key: 'b', errorCode: 'GENERAL', errorDetails: 'boom' },
      ])
      expect(requestAt().url).toBe(`${BASE}/ofrep/v1/evaluate/flags`)
      expect(requestAt().body).toEqual({ context: {} })
    })
  })

  describe('configuration', () => {
    it('throws the tagged config-missing 503 when no base URL is set', async () => {
      delete process.env.OPENFEATURE_BASE_URL

      const caught = await rejectionOf(createProvider().isEnabled('f'))

      expect(caught).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
      expect((caught as Error).message).toContain('OPENFEATURE_BASE_URL is not set')
      expect((caught as Error).message).toContain('feature flag evaluation is disabled')
      // The registered definition supplies the setup URL: secrets.js was loaded.
      expect((caught as Error).message).toContain(
        'https://openfeature.dev/docs/reference/other-technologies/ofrep/',
      )
      expect(mockFetch).not.toHaveBeenCalled()
      expect(mockTrack).toHaveBeenCalledExactlyOnceWith({
        bond: BOND,
        operation: 'evaluateFlag',
        error: { name: 'OpenFeatureNotConfigured' },
      })
    })

    it('treats a blank base URL as missing, for the bulk endpoint too', async () => {
      process.env.OPENFEATURE_BASE_URL = '   '

      const caught = await rejectionOf(createProvider().evaluateForUser('user-1'))

      expect(caught).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
      expect(mockFetch).not.toHaveBeenCalled()
      expect(mockTrack).toHaveBeenCalledExactlyOnceWith({
        bond: BOND,
        operation: 'evaluateFlags',
        error: { name: 'OpenFeatureNotConfigured' },
      })
    })

    it('honors a base URL and key resolved AFTER the provider is created (late secrets)', async () => {
      delete process.env.OPENFEATURE_BASE_URL
      const flags = createProvider()

      process.env.OPENFEATURE_BASE_URL = 'https://late.example.com'
      process.env.OPENFEATURE_API_KEY = 'late-key'
      mockFetch.mockResolvedValueOnce(jsonResponse(200, { key: 'f', value: true }))

      expect(await flags.isEnabled('f')).toBe(true)
      expect(requestAt().url).toBe('https://late.example.com/ofrep/v1/evaluate/flags/f')
      expect(requestAt().headers.get('authorization')).toBe('Bearer late-key')
    })

    it.each([
      ['a trailing slash', 'https://flags.example.com/', BASE],
      ['a path prefix', 'https://gw.example.com/flags/', 'https://gw.example.com/flags'],
      ['an /ofrep/v1 suffix', 'https://flags.example.com/ofrep/v1/', BASE],
      ['an /ofrep suffix', 'https://gw.example.com/flags/ofrep', 'https://gw.example.com/flags'],
      ['a port and plain http', 'http://localhost:8016', 'http://localhost:8016'],
    ])('accepts a base URL with %s', async (_label, configured, expected) => {
      process.env.OPENFEATURE_BASE_URL = configured
      mockFetch.mockResolvedValueOnce(jsonResponse(200, { key: 'f', value: true }))

      await createProvider().isEnabled('f')

      expect(requestAt().url).toBe(`${expected}/ofrep/v1/evaluate/flags/f`)
    })

    it.each([
      ['no scheme', 'flags.example.com'],
      ['another protocol', 'ftp://flags.example.com'],
      ['embedded credentials', 'https://' + 'user:hunter2' + '@flags.example.com'],
      ['a query string', 'https://flags.example.com/?token=hunter2'],
    ])('rejects a base URL with %s without echoing it', async (_label, configured) => {
      process.env.OPENFEATURE_BASE_URL = configured

      const caught = await rejectionOf(createProvider().isEnabled('f'))

      expect(caught).toBeInstanceOf(OpenFeatureConfigError)
      expect((caught as Error).name).toBe('OpenFeatureConfigError')
      expect((caught as Error).message).toContain('OPENFEATURE_BASE_URL')
      expect((caught as Error).message).not.toContain('hunter2')
      expect(mockFetch).not.toHaveBeenCalled()
      expect(mockTrack).toHaveBeenCalledExactlyOnceWith({
        bond: BOND,
        operation: 'evaluateFlag',
        error: { name: 'OpenFeatureConfigError' },
      })
    })

    it('falls back to OFREP_BASE_URL and OFREP_API_KEY', async () => {
      delete process.env.OPENFEATURE_BASE_URL
      process.env.OFREP_BASE_URL = 'https://ofrep.example.com'
      process.env.OFREP_API_KEY = 'ofrep-key'
      mockFetch.mockResolvedValueOnce(jsonResponse(200, { key: 'f', value: true }))

      await createProvider().isEnabled('f')

      expect(requestAt().url).toBe('https://ofrep.example.com/ofrep/v1/evaluate/flags/f')
      expect(requestAt().headers.get('authorization')).toBe('Bearer ofrep-key')
    })

    it('prefers OPENFEATURE_* over OFREP_*, and config over both', async () => {
      process.env.OFREP_BASE_URL = 'https://ofrep.example.com'
      process.env.OFREP_API_KEY = 'ofrep-key'
      process.env.OPENFEATURE_API_KEY = 'openfeature-key'
      mockFetch.mockImplementation(async () => jsonResponse(200, { key: 'f', value: true }))

      await createProvider().isEnabled('f')
      await createProvider({
        baseUrl: 'https://config.example.com/',
        apiKey: 'config-key',
      }).isEnabled('f')

      expect(requestAt(0).url).toBe(`${BASE}/ofrep/v1/evaluate/flags/f`)
      expect(requestAt(0).headers.get('authorization')).toBe('Bearer openfeature-key')
      expect(requestAt(1).url).toBe('https://config.example.com/ofrep/v1/evaluate/flags/f')
      expect(requestAt(1).headers.get('authorization')).toBe('Bearer config-key')
    })

    it.each([
      ['the 10 second default', undefined, 10_000],
      ['a configured timeout, rounded up', 2500.4, 2501],
      ['the default when the timeout is zero', 0, 10_000],
      ['the default when the timeout is negative', -5, 10_000],
      ['the default when the timeout is not a number', Number.NaN, 10_000],
      ['the longest delay a timer accepts', 1e12, 2_147_483_647],
    ])('gives each request %s', async (_label, timeoutMs, expected) => {
      const timeout = vi.spyOn(AbortSignal, 'timeout')
      mockFetch.mockResolvedValueOnce(jsonResponse(200, { key: 'f', value: true }))

      await createProvider({ timeoutMs }).isEnabled('f')

      expect(timeout).toHaveBeenCalledExactlyOnceWith(expected)
      const signal: unknown = timeout.mock.results[0]?.value
      expect(signal).toBeInstanceOf(AbortSignal)
      expect(requestAt().init?.signal).toBe(signal)
    })
  })

  describe('auth', () => {
    it.each(['api-key', 'API-KEY', 'apikey', 'X-API-Key', ' api_key '])(
      'sends X-API-Key when OPENFEATURE_AUTH_SCHEME is %j',
      async (scheme) => {
        process.env.OPENFEATURE_API_KEY = 'secret-key'
        process.env.OPENFEATURE_AUTH_SCHEME = scheme
        mockFetch.mockResolvedValueOnce(jsonResponse(200, { key: 'f', value: true }))

        await createProvider().isEnabled('f')

        expect(requestAt().headers.get('x-api-key')).toBe('secret-key')
        expect(requestAt().headers.get('authorization')).toBeNull()
      },
    )

    it('sends a Bearer token when OPENFEATURE_AUTH_SCHEME is Bearer or blank', async () => {
      process.env.OPENFEATURE_API_KEY = ' secret-key\n'
      mockFetch.mockImplementation(async () => jsonResponse(200, { key: 'f', value: true }))

      process.env.OPENFEATURE_AUTH_SCHEME = 'Bearer'
      await createProvider().isEnabled('f')
      process.env.OPENFEATURE_AUTH_SCHEME = '  '
      await createProvider().isEnabled('f')

      expect(requestAt(0).headers.get('authorization')).toBe('Bearer secret-key')
      expect(requestAt(1).headers.get('authorization')).toBe('Bearer secret-key')
    })

    it('lets the authScheme option override the environment', async () => {
      process.env.OPENFEATURE_API_KEY = 'secret-key'
      process.env.OPENFEATURE_AUTH_SCHEME = 'bearer'
      mockFetch.mockResolvedValueOnce(jsonResponse(200, { flags: [] }))

      await createProvider({ authScheme: 'api-key' }).evaluateForUser('user-1')

      expect(requestAt().headers.get('x-api-key')).toBe('secret-key')
      expect(requestAt().headers.get('authorization')).toBeNull()
    })

    it('rejects an unknown auth scheme before any request', async () => {
      process.env.OPENFEATURE_API_KEY = 'secret-key'
      process.env.OPENFEATURE_AUTH_SCHEME = 'basic'

      const caught = await rejectionOf(createProvider().isEnabled('f'))

      expect(caught).toBeInstanceOf(OpenFeatureConfigError)
      expect((caught as Error).message).toBe(
        "OPENFEATURE_AUTH_SCHEME must be 'bearer' or 'api-key'",
      )
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('ignores the auth scheme when there is no key to send', async () => {
      process.env.OPENFEATURE_AUTH_SCHEME = 'basic'
      mockFetch.mockResolvedValueOnce(jsonResponse(200, { key: 'f', value: true }))

      expect(await createProvider().isEnabled('f')).toBe(true)
    })

    it('sends configured headers, which replace the ones the bond sets', async () => {
      process.env.OPENFEATURE_API_KEY = 'secret-key'
      mockFetch.mockResolvedValueOnce(jsonResponse(200, { key: 'f', value: true }))

      await createProvider({
        headers: { 'X-Flag-Namespace': 'checkout', authorization: 'Token custom' },
      }).isEnabled('f')

      const { headers } = requestAt()
      expect(headers.get('x-flag-namespace')).toBe('checkout')
      expect(headers.get('authorization')).toBe('Token custom')
      expect(headers.get('content-type')).toBe('application/json')
    })

    it('rejects a key with a line break in it without echoing the key', async () => {
      process.env.OPENFEATURE_API_KEY = 'secret\nhunter2'

      const caught = await rejectionOf(createProvider().isEnabled('f'))

      expect(caught).toBeInstanceOf(OpenFeatureConfigError)
      expect((caught as Error).message).toContain('OPENFEATURE_API_KEY')
      expect((caught as Error).message).not.toContain('hunter2')
      expect((caught as Error).cause).toBeUndefined()
      expect(mockFetch).not.toHaveBeenCalled()
    })
  })

  describe('vendor errors', () => {
    it('maps an OFREP JSON error body to an OpenFeatureApiError (status + code + body)', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse(400, {
          key: 'f',
          errorCode: 'INVALID_CONTEXT',
          errorDetails: "Context property 'plan' must be a string",
        }),
      )

      const caught = asApiError(await rejectionOf(createProvider().isEnabled('f')))

      expect(caught.name).toBe('OpenFeatureApiError')
      expect(caught.status).toBe(400)
      expect(caught.code).toBe('INVALID_CONTEXT')
      expect(caught.body).toEqual({
        key: 'f',
        errorCode: 'INVALID_CONTEXT',
        errorDetails: "Context property 'plan' must be a string",
      })
      expect(caught.retryAfterMs).toBeUndefined()
      expect(caught.message).toBe(
        "OFREP API error 400 (INVALID_CONTEXT): Context property 'plan' must be a string",
      )
      // Not a tagged molecule error: the API middleware must NOT echo the backend's status.
      expect((caught as { statusCode?: unknown }).statusCode).toBeUndefined()
      expect((caught as { errorKey?: unknown }).errorKey).toBeUndefined()
      expect(mockTrack).toHaveBeenCalledExactlyOnceWith({
        bond: BOND,
        operation: 'evaluateFlag',
        error: { name: 'OpenFeatureHttp400' },
        detail: 'INVALID_CONTEXT',
      })
    })

    it.each([401, 403])('throws on %i with an empty body', async (status) => {
      mockFetch.mockResolvedValueOnce(new Response('', { status }))

      const caught = asApiError(await rejectionOf(createProvider().isEnabled('f')))

      expect(caught.status).toBe(status)
      expect(caught.code).toBeUndefined()
      expect(caught.body).toBeUndefined()
      expect(caught.message).toBe(`OFREP API error ${status}: no response body`)
      expect(mockTrack).toHaveBeenCalledExactlyOnceWith({
        bond: BOND,
        operation: 'evaluateFlag',
        error: { name: `OpenFeatureHttp${status}` },
      })
    })

    it('throws on a 500 with the general error body', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(500, { errorDetails: 'evaluation engine down' }))

      const caught = asApiError(await rejectionOf(createProvider().evaluateForUser('user-1')))

      expect(caught.status).toBe(500)
      expect(caught.body).toEqual({ errorDetails: 'evaluation engine down' })
      expect(caught.message).toBe('OFREP API error 500: evaluation engine down')
      expect(mockTrack).toHaveBeenCalledExactlyOnceWith({
        bond: BOND,
        operation: 'evaluateFlags',
        error: { name: 'OpenFeatureHttp500' },
      })
    })

    it('quotes a non-JSON error body (a gateway 502 page), cut to a readable length', async () => {
      mockFetch.mockResolvedValueOnce(
        new Response(`<html>Bad Gateway</html>${'x'.repeat(1000)}`, { status: 502 }),
      )

      const caught = asApiError(await rejectionOf(createProvider().isEnabled('f')))

      expect(caught.status).toBe(502)
      expect(caught.body).toBeUndefined()
      expect(caught.message.startsWith('OFREP API error 502: <html>Bad Gateway</html>xxx')).toBe(
        true,
      )
      expect(caught.message.length).toBeLessThan(340)
    })

    it('treats a 404 that is not FLAG_NOT_FOUND as a wrong base URL, not as "flag off"', async () => {
      mockFetch.mockImplementation(async () => new Response('Not Found', { status: 404 }))
      const flags = createProvider()

      const single = asApiError(await rejectionOf(flags.isEnabled('f')))
      const bulk = asApiError(await rejectionOf(flags.evaluateForUser('user-1')))

      for (const caught of [single, bulk]) {
        expect(caught.status).toBe(404)
        expect(caught.message).toContain('Not Found')
        expect(caught.message).toContain('check that OPENFEATURE_BASE_URL is the root URL')
      }
      expect(mockTrack).toHaveBeenCalledTimes(2)
    })

    it('treats a bulk 404 as an error even when it says FLAG_NOT_FOUND', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(404, { errorCode: 'FLAG_NOT_FOUND' }))

      const caught = asApiError(await rejectionOf(createProvider().evaluateForUser('user-1')))

      expect(caught.status).toBe(404)
      expect(caught.code).toBe('FLAG_NOT_FOUND')
    })

    it('throws PARSE_ERROR for a 200 that is not an OFREP evaluation (an HTML page)', async () => {
      mockFetch.mockImplementation(async () => new Response('<html>app</html>', { status: 200 }))
      const flags = createProvider()

      const single = asApiError(await rejectionOf(flags.isEnabled('f')))
      const bulk = asApiError(await rejectionOf(flags.evaluateForUser('user-1')))

      for (const caught of [single, bulk]) {
        expect(caught.status).toBe(200)
        expect(caught.code).toBe('PARSE_ERROR')
        expect(caught.message).toContain('check that OPENFEATURE_BASE_URL')
      }
      expect(mockTrack).toHaveBeenNthCalledWith(1, {
        bond: BOND,
        operation: 'evaluateFlag',
        error: { name: 'OpenFeatureHttp200' },
        detail: 'PARSE_ERROR',
      })
    })

    it.each([
      ['a JSON array', [1, 2]],
      ['an object without a flags array', { flags: 'none' }],
    ])('throws PARSE_ERROR for a bulk 200 that is %s', async (_label, body) => {
      mockFetch.mockResolvedValueOnce(jsonResponse(200, body))

      const caught = asApiError(await rejectionOf(createProvider().evaluateForUser('user-1')))

      expect(caught.code).toBe('PARSE_ERROR')
    })

    it('does not follow a redirect and says which setting to change', async () => {
      mockFetch.mockResolvedValueOnce(
        new Response('', { status: 307, headers: { Location: 'https://elsewhere.example.com/' } }),
      )

      const caught = asApiError(await rejectionOf(createProvider().isEnabled('f')))

      expect(caught.status).toBe(307)
      expect(caught.message).toContain('redirect')
      expect(caught.message).toContain('OPENFEATURE_BASE_URL')
      expect(mockFetch).toHaveBeenCalledTimes(1)
      expect(mockTrack).toHaveBeenCalledExactlyOnceWith({
        bond: BOND,
        operation: 'evaluateFlag',
        error: { name: 'OpenFeatureHttp307' },
      })
    })

    it('rethrows a network failure unchanged and reports it', async () => {
      const failure = new TypeError('fetch failed')
      mockFetch.mockRejectedValueOnce(failure)

      await expect(createProvider().isEnabled('f')).rejects.toBe(failure)

      expect(mockTrack).toHaveBeenCalledExactlyOnceWith({
        bond: BOND,
        operation: 'evaluateFlag',
        error: { name: 'OpenFeatureNetworkError' },
      })
    })

    it('reports a network failure of the bulk endpoint', async () => {
      mockFetch.mockRejectedValueOnce(new TypeError('fetch failed'))

      await expect(createProvider().evaluateForUser('user-1')).rejects.toThrow('fetch failed')

      expect(mockTrack).toHaveBeenCalledExactlyOnceWith({
        bond: BOND,
        operation: 'evaluateFlags',
        error: { name: 'OpenFeatureNetworkError' },
      })
    })

    it('aborts a request that outlives timeoutMs and reports a timeout', async () => {
      mockFetch.mockImplementation(
        (_input, init) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(init.signal?.reason))
          }),
      )

      const caught = await rejectionOf(createProvider({ timeoutMs: 15 }).isEnabled('f'))

      expect((caught as Error).name).toBe('TimeoutError')
      expect(mockTrack).toHaveBeenCalledExactlyOnceWith({
        bond: BOND,
        operation: 'evaluateFlag',
        error: { name: 'OpenFeatureTimeout' },
      })
    })

    it('reports a context that cannot be serialized as a local failure, with no request', async () => {
      const caught = await rejectionOf(
        createProvider().isEnabled('f', { attributes: { quota: 10n } }),
      )

      expect(caught).toBeInstanceOf(TypeError)
      expect(mockFetch).not.toHaveBeenCalled()
      expect(mockTrack).toHaveBeenCalledExactlyOnceWith({
        bond: BOND,
        operation: 'evaluateFlag',
        error: { name: 'OpenFeatureError' },
      })
    })
  })

  describe('rate limits (429 + Retry-After)', () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date'] })
      vi.setSystemTime(NOW)
    })

    it('holds every request back until Retry-After seconds have passed', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse(429, { errorDetails: 'slow down' }, { 'Retry-After': '30' }),
      )
      const flags = createProvider()

      const first = asApiError(await rejectionOf(flags.isEnabled('f')))
      expect(first.status).toBe(429)
      expect(first.retryAfterMs).toBe(30_000)
      expect(first.message).toBe('OFREP API error 429: slow down')

      // Inside the window: both endpoints reject at once, without a request.
      vi.setSystemTime(NOW + 10_000)
      const held = asApiError(await rejectionOf(flags.isEnabled('f')))
      const heldBulk = asApiError(await rejectionOf(flags.evaluateForUser('user-1')))
      expect(held.status).toBe(429)
      expect(held.retryAfterMs).toBe(20_000)
      expect(held.message).toContain('no request was sent')
      expect(heldBulk.retryAfterMs).toBe(20_000)
      expect(mockFetch).toHaveBeenCalledTimes(1)
      expect(mockTrack).toHaveBeenCalledTimes(3)
      expect(mockTrack).toHaveBeenLastCalledWith({
        bond: BOND,
        operation: 'evaluateFlags',
        error: { name: 'OpenFeatureHttp429' },
      })

      // After the window: requests go out again.
      vi.setSystemTime(NOW + 30_000)
      mockFetch.mockResolvedValueOnce(jsonResponse(200, { key: 'f', value: true }))
      expect(await flags.isEnabled('f')).toBe(true)
      expect(mockFetch).toHaveBeenCalledTimes(2)
    })

    it.each([
      ['an RFC 3339 date', '2026-01-01T00:01:00Z', 60_000],
      ['an HTTP date', 'Thu, 01 Jan 2026 00:00:45 GMT', 45_000],
      ['a date in the past', '2025-12-31T23:59:00Z', 0],
    ])('reads Retry-After given as %s', async (_label, header, expected) => {
      mockFetch.mockResolvedValueOnce(
        new Response('', { status: 429, headers: { 'Retry-After': header } }),
      )

      const caught = asApiError(await rejectionOf(createProvider().isEnabled('f')))

      expect(caught.retryAfterMs).toBe(expected)
    })

    it('caps an excessive Retry-After', async () => {
      mockFetch.mockResolvedValueOnce(
        new Response('', { status: 429, headers: { 'Retry-After': '86400' } }),
      )
      const flags = createProvider()

      const caught = asApiError(await rejectionOf(flags.isEnabled('f')))
      expect(caught.retryAfterMs).toBe(OPENFEATURE_MAX_RETRY_AFTER_MS)

      vi.setSystemTime(NOW + OPENFEATURE_MAX_RETRY_AFTER_MS)
      mockFetch.mockResolvedValueOnce(jsonResponse(200, { key: 'f', value: true }))
      expect(await flags.isEnabled('f')).toBe(true)
    })

    it.each([
      ['no Retry-After', undefined],
      ['an unreadable Retry-After', 'soon'],
      ['a past Retry-After', '0'],
    ])('does not hold requests back after a 429 with %s', async (_label, header) => {
      mockFetch.mockResolvedValueOnce(
        new Response('', {
          status: 429,
          headers: header === undefined ? {} : { 'Retry-After': header },
        }),
      )
      const flags = createProvider()

      const caught = asApiError(await rejectionOf(flags.isEnabled('f')))
      expect(caught.status).toBe(429)
      expect(caught.retryAfterMs).toBe(header === '0' ? 0 : undefined)

      mockFetch.mockResolvedValueOnce(jsonResponse(200, { key: 'f', value: true }))
      expect(await flags.isEnabled('f')).toBe(true)
      expect(mockFetch).toHaveBeenCalledTimes(2)
    })

    it('holds back only the backend that answered 429, and only that provider', async () => {
      mockFetch.mockResolvedValueOnce(
        new Response('', { status: 429, headers: { 'Retry-After': '30' } }),
      )
      const flags = createProvider()
      await rejectionOf(flags.isEnabled('f'))

      mockFetch.mockImplementation(async () => jsonResponse(200, { key: 'f', value: true }))
      expect(await createProvider().isEnabled('f')).toBe(true)
      process.env.OPENFEATURE_BASE_URL = 'https://other.example.com'
      expect(await flags.isEnabled('f')).toBe(true)
      expect(mockFetch).toHaveBeenCalledTimes(3)
    })
  })

  describe('bulk result revalidation (ETag)', () => {
    const flagsBody = { flags: [{ key: 'flag-a', value: true }] }

    it('sends the stored ETag as If-None-Match and reuses the result on 304', async () => {
      mockFetch
        .mockResolvedValueOnce(jsonResponse(200, flagsBody, { ETag: '"v1"' }))
        .mockResolvedValueOnce(new Response(null, { status: 304 }))
        .mockResolvedValueOnce(new Response(null, { status: 304 }))
      const flags = createProvider()

      const first = await flags.evaluateForUser('user-1')
      const second = await flags.evaluateForUser('user-1')
      const third = await flags.evaluateForUser('user-1', ['flag-a', 'missing'])

      expect(first).toEqual({ 'flag-a': true })
      expect(second).toEqual({ 'flag-a': true })
      expect(third).toEqual({ 'flag-a': true, missing: false })
      expect(mockFetch).toHaveBeenCalledTimes(3)
      expect(requestAt(0).headers.get('if-none-match')).toBeNull()
      expect(requestAt(1).headers.get('if-none-match')).toBe('"v1"')
      expect(requestAt(2).headers.get('if-none-match')).toBe('"v1"')
      expect(requestAt(1).body).toEqual({ context: { targetingKey: 'user-1' } })
      expect(mockTrack).not.toHaveBeenCalled()
    })

    it('replaces the stored result when the flags changed', async () => {
      mockFetch
        .mockResolvedValueOnce(jsonResponse(200, flagsBody, { ETag: '"v1"' }))
        .mockResolvedValueOnce(
          jsonResponse(200, { flags: [{ key: 'flag-a', value: false }] }, { ETag: '"v2"' }),
        )
        .mockResolvedValueOnce(new Response(null, { status: 304 }))
      const flags = createProvider()

      await flags.evaluateForUser('user-1')
      expect(await flags.evaluateForUser('user-1')).toEqual({ 'flag-a': false })
      expect(await flags.evaluateForUser('user-1')).toEqual({ 'flag-a': false })

      expect(requestAt(2).headers.get('if-none-match')).toBe('"v2"')
    })

    it('keeps a separate entry per user, key and provider', async () => {
      mockFetch.mockImplementation(async () => jsonResponse(200, flagsBody, { ETag: '"v1"' }))
      const flags = createProvider()

      await flags.evaluateForUser('user-1')
      await flags.evaluateForUser('user-2')
      process.env.OPENFEATURE_API_KEY = 'another-environment'
      await flags.evaluateForUser('user-1')
      await createProvider().evaluateForUser('user-1')
      await flags.evaluateForUser('user-1')

      expect(requestAt(1).headers.get('if-none-match')).toBeNull()
      expect(requestAt(2).headers.get('if-none-match')).toBeNull()
      expect(requestAt(3).headers.get('if-none-match')).toBeNull()
      expect(requestAt(4).headers.get('if-none-match')).toBe('"v1"')
    })

    it('stores nothing for a response without an ETag, and drops the entry it replaces', async () => {
      mockFetch
        .mockResolvedValueOnce(jsonResponse(200, flagsBody, { ETag: '"v1"' }))
        .mockResolvedValueOnce(jsonResponse(200, flagsBody))
        .mockResolvedValueOnce(jsonResponse(200, flagsBody))
      const flags = createProvider()

      await flags.evaluateForUser('user-1')
      await flags.evaluateForUser('user-1')
      await flags.evaluateForUser('user-1')

      expect(requestAt(1).headers.get('if-none-match')).toBe('"v1"')
      expect(requestAt(2).headers.get('if-none-match')).toBeNull()
    })

    it('never revalidates when cacheSize is 0', async () => {
      mockFetch.mockImplementation(async () => jsonResponse(200, flagsBody, { ETag: '"v1"' }))
      const flags = createProvider({ cacheSize: 0 })

      await flags.evaluateForUser('user-1')
      await flags.evaluateForUser('user-1')

      expect(requestAt(1).headers.get('if-none-match')).toBeNull()
    })

    it.each([Number.NaN, -1])(
      'keeps the default cache size for an unusable cacheSize (%s)',
      async (cacheSize) => {
        mockFetch.mockImplementation(async () => jsonResponse(200, flagsBody, { ETag: '"v1"' }))
        const flags = createProvider({ cacheSize })

        await flags.evaluateForUser('user-1')
        await flags.evaluateForUser('user-1')

        expect(requestAt(1).headers.get('if-none-match')).toBe('"v1"')
      },
    )

    it('forgets the least recently used context past cacheSize', async () => {
      mockFetch.mockImplementation(async () => jsonResponse(200, flagsBody, { ETag: '"v1"' }))
      const flags = createProvider({ cacheSize: 2 })

      await flags.evaluateForUser('user-1')
      await flags.evaluateForUser('user-2')
      await flags.evaluateForUser('user-1') // revalidated: now the most recently used
      await flags.evaluateForUser('user-3') // evicts user-2
      await flags.evaluateForUser('user-2')
      await flags.evaluateForUser('user-3')

      expect(requestAt(2).headers.get('if-none-match')).toBe('"v1"')
      expect(requestAt(4).headers.get('if-none-match')).toBeNull()
      expect(requestAt(5).headers.get('if-none-match')).toBe('"v1"')
    })

    it('keeps the stored result when a later request fails, and revalidates afterwards', async () => {
      mockFetch
        .mockResolvedValueOnce(jsonResponse(200, flagsBody, { ETag: '"v1"' }))
        .mockResolvedValueOnce(jsonResponse(500, { errorDetails: 'down' }))
        .mockResolvedValueOnce(new Response(null, { status: 304 }))
      const flags = createProvider()

      await flags.evaluateForUser('user-1')
      await expect(flags.evaluateForUser('user-1')).rejects.toBeInstanceOf(OpenFeatureApiError)
      expect(await flags.evaluateForUser('user-1')).toEqual({ 'flag-a': true })

      expect(requestAt(2).headers.get('if-none-match')).toBe('"v1"')
    })

    it('rejects a 304 it has no stored result for', async () => {
      mockFetch.mockImplementation(async () => new Response(null, { status: 304 }))

      const bulk = asApiError(await rejectionOf(createProvider().evaluateForUser('user-1')))
      const single = asApiError(await rejectionOf(createProvider().isEnabled('f')))

      expect(bulk.status).toBe(304)
      expect(bulk.code).toBe('PARSE_ERROR')
      expect(bulk.message).toContain('304 Not Modified')
      expect(single.status).toBe(304)
    })
  })
})
