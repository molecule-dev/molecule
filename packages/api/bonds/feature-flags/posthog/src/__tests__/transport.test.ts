/**
 * Tests for the PostHog HTTP client.
 *
 * @module
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { mockTrackBondFailure, mockLogger } = vi.hoisted(() => ({
  mockTrackBondFailure: vi.fn(),
  mockLogger: { trace: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}))

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: mockTrackBondFailure,
}))

vi.mock('@molecule/api-bond', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getLogger: () => mockLogger,
}))

import {
  getClient,
  POSTHOG_DEFAULT_BASE_URL,
  POSTHOG_DEFAULT_PRIVATE_API_URL,
  POSTHOG_EVALUATION_TIMEOUT_MS,
  POSTHOG_MANAGEMENT_TIMEOUT_MS,
  PostHogApiError,
} from '../transport.js'

// The global fetch the client uses (no SDK — the bond is dependency-free).
const mockFetch = vi.fn<(input: string | URL | Request, init?: RequestInit) => Promise<Response>>()

/**
 * Builds a JSON `Response` the way PostHog answers.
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
 * Reads one request the client made.
 * @param index - Which fetch call, in order.
 * @returns The URL, init, headers and parsed JSON body of that call.
 */
const requestAt = (
  index = 0,
): { url: string; init: RequestInit; headers: Headers; body: unknown } => {
  const call = mockFetch.mock.calls[index]
  if (!call) throw new Error(`fetch call ${index} was not made`)
  const [input, init = {}] = call
  return {
    url: String(input),
    init,
    headers: new Headers(init.headers),
    body: init.body === undefined || init.body === null ? undefined : JSON.parse(String(init.body)),
  }
}

/**
 * Awaits a promise that must reject.
 * @param promise - The promise.
 * @returns The rejection reason.
 */
const rejection = async (promise: Promise<unknown>): Promise<unknown> => {
  try {
    await promise
  } catch (error) {
    return error
  }
  throw new Error('expected the promise to reject')
}

/** A stored flag definition as PostHog's REST API returns it. */
const definition = (overrides?: Record<string, unknown>): Record<string, unknown> => ({
  id: 77,
  key: 'dark-mode',
  name: 'Enable dark mode',
  active: true,
  deleted: false,
  filters: { groups: [{ properties: [], rollout_percentage: null, variant: null }] },
  version: 3,
  created_at: '2026-01-01T00:00:00.000Z',
  updated_at: '2026-02-01T00:00:00.000Z',
  created_by: { id: 1, email: 'someone@example.com' },
  ...overrides,
})

describe('PostHog client', () => {
  const originalEnv = process.env

  beforeEach(() => {
    vi.resetAllMocks()
    vi.stubGlobal('fetch', mockFetch)
    process.env = { ...originalEnv }
    process.env.POSTHOG_API_KEY = 'phc_test_project_key'
    process.env.POSTHOG_PERSONAL_API_KEY = 'phx_test_personal_key'
    process.env.POSTHOG_PROJECT_ID = '4242'
    delete process.env.POSTHOG_HOST
    delete process.env.POSTHOG_BASE_URL
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    process.env = originalEnv
  })

  describe('constants', () => {
    it('exports the default origins and timeouts', () => {
      expect(POSTHOG_DEFAULT_BASE_URL).toBe('https://us.i.posthog.com')
      expect(POSTHOG_DEFAULT_PRIVATE_API_URL).toBe('https://us.posthog.com')
      expect(POSTHOG_EVALUATION_TIMEOUT_MS).toBe(3000)
      expect(POSTHOG_MANAGEMENT_TIMEOUT_MS).toBe(10000)
    })

    it('returns a client that sends nothing until a method is called', () => {
      const client = getClient()

      expect(typeof client.evaluate).toBe('function')
      expect(typeof client.listFlags).toBe('function')
      expect(typeof client.createFlag).toBe('function')
      expect(typeof client.updateFlag).toBe('function')
      expect(mockFetch).not.toHaveBeenCalled()
    })
  })

  describe('evaluate', () => {
    it('POSTs the project key and distinct id to /flags/?v=2 and normalizes the answer', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse(200, {
          flags: {
            'dark-mode': {
              key: 'dark-mode',
              enabled: true,
              reason: { code: 'condition_match', condition_index: 0, description: 'Matched' },
              metadata: { id: 1, version: 1, payload: '{"theme":"midnight"}' },
            },
            'checkout-experiment': {
              key: 'checkout-experiment',
              enabled: true,
              variant: 'one-page',
              reason: { code: 'condition_match', condition_index: 1 },
              metadata: { id: 2, version: 42 },
            },
            'beta-export': {
              key: 'beta-export',
              enabled: false,
              reason: { code: 'no_condition_match', condition_index: 0 },
              metadata: { id: 3, version: 1 },
            },
          },
          errorsWhileComputingFlags: false,
          requestId: '550e8400-e29b-41d4-a716-446655440000',
        }),
      )

      const result = await getClient().evaluate({ distinctId: 'user-1' })

      expect(mockFetch).toHaveBeenCalledTimes(1)
      const { url, init, headers, body } = requestAt()
      expect(url).toBe('https://us.i.posthog.com/flags/?v=2')
      expect(init.method).toBe('POST')
      expect(init.redirect).toBe('error')
      expect(init.signal).toBeInstanceOf(AbortSignal)
      expect(headers.get('content-type')).toBe('application/json')
      // The project key travels in the body; no Authorization header is sent.
      expect(headers.get('authorization')).toBeNull()
      expect(body).toEqual({
        api_key: 'phc_test_project_key',
        distinct_id: 'user-1',
        geoip_disable: true,
        evaluation_runtime: 'server',
      })
      expect(result).toEqual({
        flags: {
          'dark-mode': {
            key: 'dark-mode',
            enabled: true,
            payload: { theme: 'midnight' },
            reason: 'condition_match',
          },
          'checkout-experiment': {
            key: 'checkout-experiment',
            enabled: true,
            variant: 'one-page',
            reason: 'condition_match',
          },
          'beta-export': { key: 'beta-export', enabled: false, reason: 'no_condition_match' },
        },
        errorsWhileComputingFlags: false,
        quotaLimited: false,
        requestId: '550e8400-e29b-41d4-a716-446655440000',
      })
      expect(mockTrackBondFailure).not.toHaveBeenCalled()
      expect(mockLogger.warn).not.toHaveBeenCalled()
    })

    it('sends every optional field under PostHog names', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(200, { flags: {} }))

      await getClient().evaluate({
        distinctId: 'user-1',
        personProperties: { plan: 'pro', seats: 12 },
        groups: { company: 'acme' },
        groupProperties: { company: { industry: 'robots' } },
        flagKeys: ['dark-mode', 'beta-export'],
        evaluationContexts: ['production', 'api'],
        evaluationRuntime: 'all',
        timeoutMs: 500,
      })

      expect(requestAt().body).toEqual({
        api_key: 'phc_test_project_key',
        distinct_id: 'user-1',
        geoip_disable: true,
        evaluation_runtime: 'all',
        person_properties: { plan: 'pro', seats: 12 },
        groups: { company: 'acme' },
        group_properties: { company: { industry: 'robots' } },
        flag_keys_to_evaluate: ['dark-mode', 'beta-export'],
        evaluation_contexts: ['production', 'api'],
      })
    })

    it('leaves an empty evaluation context list out of the request', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(200, { flags: {} }))

      await getClient().evaluate({ distinctId: 'user-1', evaluationContexts: [] })

      expect(requestAt().body).not.toHaveProperty('evaluation_contexts')
    })

    it('gives the request its timeout as an abort signal', async () => {
      const timeout = vi.spyOn(AbortSignal, 'timeout')
      mockFetch.mockImplementation(async () => jsonResponse(200, { flags: {} }))

      await getClient().evaluate({ distinctId: 'user-1' })
      await getClient().evaluate({ distinctId: 'user-1', timeoutMs: 500 })

      expect(timeout).toHaveBeenNthCalledWith(1, 3000)
      expect(timeout).toHaveBeenNthCalledWith(2, 500)
    })

    it('decodes payloads and treats anything not marked enabled as off', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse(200, {
          flags: {
            'json-string': { enabled: true, metadata: { payload: '[1,2,3]' } },
            'json-null': { enabled: true, metadata: { payload: 'null' } },
            'plain-text': { enabled: true, metadata: { payload: 'not json' } },
            'already-object': { enabled: true, metadata: { payload: { color: 'blue' } } },
            'null-payload': { enabled: true, metadata: { payload: null } },
            'failed-flag': { enabled: true, failed: true },
            'truthy-not-true': { enabled: 'yes' },
            'not-an-object': true,
            constructor: { enabled: true },
          },
        }),
      )

      const { flags } = await getClient().evaluate({ distinctId: 'user-1' })

      expect(flags['json-string']).toEqual({
        key: 'json-string',
        enabled: true,
        payload: [1, 2, 3],
      })
      expect(flags['json-null']).toEqual({ key: 'json-null', enabled: true, payload: null })
      expect(flags['plain-text']).toEqual({
        key: 'plain-text',
        enabled: true,
        payload: 'not json',
      })
      expect(flags['already-object']).toEqual({
        key: 'already-object',
        enabled: true,
        payload: { color: 'blue' },
      })
      expect(flags['null-payload']).toEqual({ key: 'null-payload', enabled: true })
      expect(flags['failed-flag']).toEqual({ key: 'failed-flag', enabled: false })
      expect(flags['truthy-not-true']).toEqual({ key: 'truthy-not-true', enabled: false })
      expect(flags['not-an-object']).toEqual({ key: 'not-an-object', enabled: false })
      // A flag named like an Object.prototype member is an ordinary own entry.
      expect(Object.hasOwn(flags, 'constructor')).toBe(true)
      expect(flags.constructor).toEqual({ key: 'constructor', enabled: true })
    })

    it('rejects an empty distinct id before contacting PostHog', async () => {
      const error = await rejection(getClient().evaluate({ distinctId: '' }))

      expect(error).toBeInstanceOf(TypeError)
      expect(mockFetch).not.toHaveBeenCalled()
      expect(mockTrackBondFailure).not.toHaveBeenCalled()
    })

    it('tags a missing POSTHOG_API_KEY as a config-missing 503', async () => {
      delete process.env.POSTHOG_API_KEY

      const error = await rejection(getClient().evaluate({ distinctId: 'user-1' }))

      expect((error as { message?: string }).message).toContain('POSTHOG_API_KEY is not set')
      expect((error as { statusCode?: number }).statusCode).toBe(503)
      expect((error as { errorKey?: string }).errorKey).toBe('config.notConfigured')
      expect(mockFetch).not.toHaveBeenCalled()
      expect(mockTrackBondFailure).toHaveBeenCalledExactlyOnceWith({
        bond: 'feature-flags-posthog',
        operation: 'evaluate',
        error: { name: 'PostHogNotConfigured' },
      })
    })

    it('reads the key at call time, not at import time', async () => {
      delete process.env.POSTHOG_API_KEY
      const client = getClient()
      process.env.POSTHOG_API_KEY = 'phc_late_resolved_key'
      mockFetch.mockResolvedValueOnce(jsonResponse(200, { flags: {} }))

      await client.evaluate({ distinctId: 'user-1' })

      expect(requestAt().body).toMatchObject({ api_key: 'phc_late_resolved_key' })
    })

    it('maps a PostHog JSON error to a PostHogApiError and reports it', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse(401, {
          type: 'authentication_error',
          code: 'authentication_failed',
          detail: 'The provided API key is invalid or has expired.',
          attr: null,
        }),
      )

      const error = await rejection(getClient().evaluate({ distinctId: 'user-1' }))

      expect(error).toBeInstanceOf(PostHogApiError)
      if (!(error instanceof PostHogApiError)) throw new Error('unreachable')
      expect(error.name).toBe('PostHogApiError')
      expect(error.status).toBe(401)
      expect(error.code).toBe('authentication_failed')
      expect(error.body).toEqual({
        type: 'authentication_error',
        code: 'authentication_failed',
        detail: 'The provided API key is invalid or has expired.',
        attr: null,
      })
      expect(error.message).toBe(
        'PostHog API error 401 (authentication_failed): The provided API key is invalid or has expired.',
      )
      // Not a tagged molecule error: the API middleware must NOT echo PostHog's status.
      expect((error as { statusCode?: unknown }).statusCode).toBeUndefined()
      expect((error as { errorKey?: unknown }).errorKey).toBeUndefined()
      expect(mockTrackBondFailure).toHaveBeenCalledExactlyOnceWith({
        bond: 'feature-flags-posthog',
        operation: 'evaluate',
        error: { name: 'PostHogHttp401' },
        detail: 'authentication_failed',
      })
    })

    it('maps a non-JSON 5xx (a gateway page) to a PostHogApiError', async () => {
      mockFetch.mockResolvedValueOnce(new Response('<html>Bad Gateway</html>', { status: 502 }))

      const error = await rejection(getClient().evaluate({ distinctId: 'user-1' }))

      expect(error).toBeInstanceOf(PostHogApiError)
      if (!(error instanceof PostHogApiError)) throw new Error('unreachable')
      expect(error.status).toBe(502)
      expect(error.code).toBeUndefined()
      expect(error.body).toBeUndefined()
      expect(error.message).toBe('PostHog API error 502: <html>Bad Gateway</html>')
      expect(mockTrackBondFailure).toHaveBeenCalledExactlyOnceWith({
        bond: 'feature-flags-posthog',
        operation: 'evaluate',
        error: { name: 'PostHogHttp502' },
      })
    })

    it('keeps an error message short when the body is long or empty', async () => {
      mockFetch.mockResolvedValueOnce(new Response('x'.repeat(2000), { status: 500 }))
      const long = await rejection(getClient().evaluate({ distinctId: 'user-1' }))
      mockFetch.mockResolvedValueOnce(new Response('', { status: 503 }))
      const empty = await rejection(getClient().evaluate({ distinctId: 'user-1' }))

      expect((long as Error).message).toBe(`PostHog API error 500: ${'x'.repeat(500)}`)
      expect((empty as Error).message).toBe('PostHog API error 503: no response body')
    })

    it('reports a network failure and rethrows it unchanged', async () => {
      const failure = new TypeError('fetch failed')
      mockFetch.mockRejectedValueOnce(failure)

      const error = await rejection(getClient().evaluate({ distinctId: 'user-1' }))

      expect(error).toBe(failure)
      expect(mockTrackBondFailure).toHaveBeenCalledExactlyOnceWith({
        bond: 'feature-flags-posthog',
        operation: 'evaluate',
        error: { name: 'PostHogError' },
      })
    })

    it('refuses a 2xx answer that is not a flags document', async () => {
      mockFetch.mockResolvedValueOnce(new Response('<html>Welcome</html>', { status: 200 }))

      const error = await rejection(getClient().evaluate({ distinctId: 'user-1' }))

      expect(error).toBeInstanceOf(PostHogApiError)
      if (!(error instanceof PostHogApiError)) throw new Error('unreachable')
      expect(error.status).toBe(200)
      expect(error.message).toBe(
        'PostHog API error 200: unexpected /flags response: <html>Welcome</html>',
      )
      expect(mockTrackBondFailure).toHaveBeenCalledExactlyOnceWith({
        bond: 'feature-flags-posthog',
        operation: 'evaluate',
        error: { name: 'PostHogHttp200' },
      })
    })
  })

  describe('degraded evaluations', () => {
    it('reports an over-quota answer every time and logs it once a minute', async () => {
      vi.resetModules()
      const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000)
      const fresh = await import('../transport.js')
      mockFetch.mockImplementation(async () =>
        jsonResponse(200, {
          flags: {},
          errorsWhileComputingFlags: false,
          quotaLimited: ['feature_flags'],
        }),
      )

      const first = await fresh.getClient().evaluate({ distinctId: 'user-1' })
      await fresh.getClient().evaluate({ distinctId: 'user-2' })

      expect(first).toEqual({ flags: {}, errorsWhileComputingFlags: false, quotaLimited: true })
      expect(mockTrackBondFailure).toHaveBeenCalledTimes(2)
      expect(mockTrackBondFailure).toHaveBeenLastCalledWith({
        bond: 'feature-flags-posthog',
        operation: 'evaluate',
        error: { name: 'PostHogQuotaLimited' },
      })
      expect(mockLogger.warn).toHaveBeenCalledTimes(1)
      expect(mockLogger.warn).toHaveBeenCalledWith(expect.stringContaining('over quota'))

      now.mockReturnValue(1_000_000 + 60_000)
      await fresh.getClient().evaluate({ distinctId: 'user-3' })

      expect(mockLogger.warn).toHaveBeenCalledTimes(2)
    })

    it('reports a partial evaluation without throwing', async () => {
      vi.resetModules()
      const fresh = await import('../transport.js')
      mockFetch.mockResolvedValueOnce(
        jsonResponse(200, {
          flags: { 'dark-mode': { key: 'dark-mode', enabled: true } },
          errorsWhileComputingFlags: true,
        }),
      )

      const result = await fresh.getClient().evaluate({ distinctId: 'user-1' })

      expect(result.errorsWhileComputingFlags).toBe(true)
      expect(result.flags['dark-mode'].enabled).toBe(true)
      expect(mockTrackBondFailure).toHaveBeenCalledExactlyOnceWith({
        bond: 'feature-flags-posthog',
        operation: 'evaluate',
        error: { name: 'PostHogPartialEvaluation' },
      })
      expect(mockLogger.warn).toHaveBeenCalledExactlyOnceWith(
        expect.stringContaining('could not compute some feature flags'),
      )
    })

    it('does not read another quota-limited resource as a flag quota', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse(200, { flags: {}, quotaLimited: ['recordings'] }),
      )

      const result = await getClient().evaluate({ distinctId: 'user-1' })

      expect(result.quotaLimited).toBe(false)
      expect(mockTrackBondFailure).not.toHaveBeenCalled()
    })
  })

  describe('base URL', () => {
    it('uses POSTHOG_HOST, without its trailing slash', async () => {
      process.env.POSTHOG_HOST = 'https://eu.i.posthog.com/'
      mockFetch.mockResolvedValueOnce(jsonResponse(200, { flags: {} }))

      await getClient().evaluate({ distinctId: 'user-1' })

      expect(requestAt().url).toBe('https://eu.i.posthog.com/flags/?v=2')
    })

    it('lets POSTHOG_BASE_URL win over POSTHOG_HOST', async () => {
      process.env.POSTHOG_HOST = 'https://eu.i.posthog.com'
      process.env.POSTHOG_BASE_URL = 'https://flags-proxy.example.com/posthog//'
      mockFetch.mockResolvedValueOnce(jsonResponse(200, { flags: {} }))

      await getClient().evaluate({ distinctId: 'user-1' })

      expect(requestAt().url).toBe('https://flags-proxy.example.com/posthog/flags/?v=2')
    })

    it('honors a base URL resolved after import', async () => {
      const client = getClient()
      process.env.POSTHOG_BASE_URL = 'https://late-broker.example.com'
      mockFetch.mockResolvedValueOnce(jsonResponse(200, { flags: {} }))

      await client.evaluate({ distinctId: 'user-1' })

      expect(requestAt().url).toBe('https://late-broker.example.com/flags/?v=2')
    })

    it.each([
      ['the default host', undefined, 'https://us.posthog.com'],
      ['PostHog Cloud US', 'https://us.i.posthog.com/', 'https://us.posthog.com'],
      ['PostHog Cloud EU', 'https://eu.i.posthog.com', 'https://eu.posthog.com'],
      ['the legacy app host', 'https://app.posthog.com', 'https://app.posthog.com'],
      ['a self-hosted instance', 'https://posthog.example.com', 'https://posthog.example.com'],
    ])('sends management calls for %s to the private API origin', async (_label, host, origin) => {
      if (host) process.env.POSTHOG_HOST = host
      mockFetch.mockResolvedValueOnce(jsonResponse(200, { results: [], next: null }))

      await getClient().listFlags()

      expect(requestAt().url).toBe(`${origin}/api/projects/4242/feature_flags/?limit=100&offset=0`)
    })

    it('sends management calls to POSTHOG_BASE_URL when it is set', async () => {
      process.env.POSTHOG_BASE_URL = 'https://flags-proxy.example.com'
      mockFetch.mockResolvedValueOnce(jsonResponse(200, { results: [], next: null }))

      await getClient().listFlags()

      expect(requestAt().url).toBe(
        'https://flags-proxy.example.com/api/projects/4242/feature_flags/?limit=100&offset=0',
      )
    })
  })

  describe('listFlags', () => {
    it('GETs the project flags with the personal API key and normalizes them', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse(200, {
          count: 4,
          next: null,
          previous: null,
          results: [
            definition({
              filters: {
                groups: [
                  {
                    properties: [
                      { key: 'plan', value: 'pro', operator: 'exact', type: 'person' },
                      { key: 12, value: ['a'], type: 'person' },
                    ],
                    rollout_percentage: 25,
                  },
                ],
                multivariate: null,
                payloads: { true: '{"a":1}' },
              },
            }),
            definition({ id: 78, key: 'gone', deleted: true }),
            definition({
              id: 79,
              key: 'sparse',
              name: null,
              active: null,
              filters: null,
              version: null,
              updated_at: null,
            }),
            { key: 'no-id' },
            'not-an-object',
          ],
        }),
      )

      const flags = await getClient().listFlags()

      const { url, init, headers, body } = requestAt()
      expect(url).toBe('https://us.posthog.com/api/projects/4242/feature_flags/?limit=100&offset=0')
      expect(init.method).toBe('GET')
      expect(init.redirect).toBe('error')
      expect(init.signal).toBeInstanceOf(AbortSignal)
      expect(headers.get('authorization')).toBe('Bearer phx_test_personal_key')
      expect(headers.get('content-type')).toBeNull()
      expect(body).toBeUndefined()
      expect(flags).toEqual([
        {
          id: 77,
          key: 'dark-mode',
          name: 'Enable dark mode',
          active: true,
          deleted: false,
          filters: {
            groups: [
              {
                properties: [
                  { key: 'plan', value: 'pro', operator: 'exact', type: 'person' },
                  { key: '12', value: ['a'], operator: null, type: 'person' },
                ],
                rollout_percentage: 25,
                variant: null,
              },
            ],
            multivariate: null,
            payloads: { true: '{"a":1}' },
          },
          version: 3,
          created_at: '2026-01-01T00:00:00.000Z',
          updated_at: '2026-02-01T00:00:00.000Z',
        },
        {
          id: 79,
          key: 'sparse',
          name: '',
          active: false,
          deleted: false,
          filters: {},
          version: null,
          created_at: '2026-01-01T00:00:00.000Z',
          updated_at: null,
        },
      ])
      expect(mockTrackBondFailure).not.toHaveBeenCalled()
    })

    it('asks for one key when given one', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(200, { results: [definition()], next: null }))

      await getClient().listFlags({ key: 'dark mode & more' })

      expect(requestAt().url).toBe(
        'https://us.posthog.com/api/projects/4242/feature_flags/?limit=100&offset=0&key=dark+mode+%26+more',
      )
    })

    it('follows pages by offset until PostHog reports no next page', async () => {
      mockFetch
        .mockResolvedValueOnce(
          jsonResponse(200, {
            next: 'https://us.posthog.com/api/projects/4242/feature_flags/?limit=100&offset=2',
            results: [definition({ id: 1, key: 'a' }), definition({ id: 2, key: 'b' })],
          }),
        )
        .mockResolvedValueOnce(
          jsonResponse(200, { next: null, results: [definition({ id: 3, key: 'c' })] }),
        )

      const flags = await getClient().listFlags()

      expect(flags.map((flag) => flag.key)).toEqual(['a', 'b', 'c'])
      expect(mockFetch).toHaveBeenCalledTimes(2)
      expect(requestAt(1).url).toBe(
        'https://us.posthog.com/api/projects/4242/feature_flags/?limit=100&offset=2',
      )
    })

    it('stops when a page is empty even if PostHog names a next page', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse(200, { next: 'https://us.posthog.com/next', results: [] }),
      )

      await expect(getClient().listFlags()).resolves.toEqual([])
      expect(mockFetch).toHaveBeenCalledTimes(1)
    })

    it('prefers the project id it is given, URL-encoded', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(200, { results: [], next: null }))

      await getClient().listFlags({ projectId: 'team/9' })

      expect(requestAt().url).toBe(
        'https://us.posthog.com/api/projects/team%2F9/feature_flags/?limit=100&offset=0',
      )
    })

    it('tags a missing POSTHOG_PERSONAL_API_KEY as a config-missing 503', async () => {
      delete process.env.POSTHOG_PERSONAL_API_KEY

      const error = await rejection(getClient().listFlags())

      expect((error as { message?: string }).message).toContain(
        'POSTHOG_PERSONAL_API_KEY is not set',
      )
      expect((error as { statusCode?: number }).statusCode).toBe(503)
      expect((error as { errorKey?: string }).errorKey).toBe('config.notConfigured')
      expect(mockFetch).not.toHaveBeenCalled()
      expect(mockTrackBondFailure).toHaveBeenCalledExactlyOnceWith({
        bond: 'feature-flags-posthog',
        operation: 'listFlags',
        error: { name: 'PostHogNotConfigured' },
      })
    })

    it('tags a missing POSTHOG_PROJECT_ID as a config-missing 503', async () => {
      delete process.env.POSTHOG_PROJECT_ID

      const error = await rejection(getClient().listFlags())

      expect((error as { message?: string }).message).toContain('POSTHOG_PROJECT_ID is not set')
      expect((error as { statusCode?: number }).statusCode).toBe(503)
      expect((error as { errorKey?: string }).errorKey).toBe('config.notConfigured')
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('refuses a 2xx answer that is not a list', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(200, { detail: 'ok' }))

      const error = await rejection(getClient().listFlags())

      expect(error).toBeInstanceOf(PostHogApiError)
      expect((error as Error).message).toBe(
        'PostHog API error 200: unexpected feature flag list response: {"detail":"ok"}',
      )
    })

    it('reports a rate limit as a PostHogApiError', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse(429, {
          type: 'throttled_error',
          code: 'throttled',
          detail: 'Request was throttled. Expected available in 30 seconds.',
          attr: null,
        }),
      )

      const error = await rejection(getClient().listFlags())

      expect(error).toBeInstanceOf(PostHogApiError)
      if (!(error instanceof PostHogApiError)) throw new Error('unreachable')
      expect(error.status).toBe(429)
      expect(error.code).toBe('throttled')
      expect(mockTrackBondFailure).toHaveBeenCalledExactlyOnceWith({
        bond: 'feature-flags-posthog',
        operation: 'listFlags',
        error: { name: 'PostHogHttp429' },
        detail: 'throttled',
      })
    })
  })

  describe('createFlag', () => {
    it('POSTs the flag as JSON with the personal API key', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(201, definition({ id: 90, key: 'new-flag' })))
      const flag = {
        key: 'new-flag',
        name: 'A new flag',
        active: true,
        filters: { groups: [{ properties: [], rollout_percentage: 50 }] },
      }

      const created = await getClient().createFlag(flag)

      const { url, init, headers, body } = requestAt()
      expect(url).toBe('https://us.posthog.com/api/projects/4242/feature_flags/')
      expect(init.method).toBe('POST')
      expect(headers.get('authorization')).toBe('Bearer phx_test_personal_key')
      expect(headers.get('content-type')).toBe('application/json')
      expect(body).toEqual(flag)
      expect(created.id).toBe(90)
      expect(created.key).toBe('new-flag')
    })

    it('maps a missing scope to a PostHogApiError and reports it', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse(403, {
          type: 'authentication_error',
          code: 'permission_denied',
          detail: "API key missing required scope 'feature_flag:write'",
          attr: null,
        }),
      )

      const error = await rejection(getClient().createFlag({ key: 'new-flag' }))

      expect(error).toBeInstanceOf(PostHogApiError)
      if (!(error instanceof PostHogApiError)) throw new Error('unreachable')
      expect(error.status).toBe(403)
      expect(error.code).toBe('permission_denied')
      expect(mockTrackBondFailure).toHaveBeenCalledExactlyOnceWith({
        bond: 'feature-flags-posthog',
        operation: 'createFlag',
        error: { name: 'PostHogHttp403' },
        detail: 'permission_denied',
      })
    })

    it('refuses a 2xx answer that is not a flag definition', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(201, { key: 'no-id' }))

      const error = await rejection(getClient().createFlag({ key: 'no-id' }))

      expect(error).toBeInstanceOf(PostHogApiError)
      expect((error as Error).message).toBe(
        'PostHog API error 201: unexpected feature flag response: {"key":"no-id"}',
      )
    })
  })

  describe('updateFlag', () => {
    it('PATCHes the flag by id', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(200, definition({ active: false, version: 4 })))

      const updated = await getClient().updateFlag(77, { active: false, version: 3 })

      const { url, init, headers, body } = requestAt()
      expect(url).toBe('https://us.posthog.com/api/projects/4242/feature_flags/77/')
      expect(init.method).toBe('PATCH')
      expect(headers.get('authorization')).toBe('Bearer phx_test_personal_key')
      expect(body).toEqual({ active: false, version: 3 })
      expect(updated.active).toBe(false)
      expect(updated.version).toBe(4)
    })

    it('keeps the field a validation error is about', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse(400, {
          type: 'validation_error',
          code: 'invalid_input',
          detail: 'Only letters, numbers, hyphens (-) & underscores (_) are allowed.',
          attr: 'key',
        }),
      )

      const error = await rejection(getClient().updateFlag(77, { key: 'not allowed!' }))

      expect(error).toBeInstanceOf(PostHogApiError)
      if (!(error instanceof PostHogApiError)) throw new Error('unreachable')
      expect(error.status).toBe(400)
      expect(error.body?.attr).toBe('key')
    })

    it('reports a network failure and rethrows it unchanged', async () => {
      const failure = new TypeError('fetch failed')
      mockFetch.mockRejectedValueOnce(failure)

      const error = await rejection(getClient().updateFlag(77, { active: true }))

      expect(error).toBe(failure)
      expect(mockTrackBondFailure).toHaveBeenCalledExactlyOnceWith({
        bond: 'feature-flags-posthog',
        operation: 'updateFlag',
        error: { name: 'PostHogError' },
      })
    })
  })
})
