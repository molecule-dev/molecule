/**
 * Tests for the PostHog feature flags provider.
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

import { createProvider } from '../provider.js'
import { PostHogApiError } from '../transport.js'

// The global fetch the bond uses (no SDK — the bond is dependency-free).
const mockFetch = vi.fn<(input: string | URL | Request, init?: RequestInit) => Promise<Response>>()

const FLAGS_URL = 'https://us.i.posthog.com/flags/?v=2'
const MANAGEMENT_URL = 'https://us.posthog.com/api/projects/4242/feature_flags/'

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
 * Reads one request the bond made.
 * @param index - Which fetch call, in order.
 * @returns The URL, method, headers and parsed JSON body of that call.
 */
const requestAt = (
  index = 0,
): { url: string; method: string | undefined; headers: Headers; body: unknown } => {
  const call = mockFetch.mock.calls[index]
  if (!call) throw new Error(`fetch call ${index} was not made`)
  const [input, init = {}] = call
  return {
    url: String(input),
    method: init.method,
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

/**
 * A `/flags` answer.
 * @param flags - Flag key to PostHog's detail object (or a plain enabled boolean).
 * @param extra - Extra top-level fields.
 * @returns The response body.
 */
const flagsBody = (
  flags: Record<string, boolean | Record<string, unknown>>,
  extra?: Record<string, unknown>,
): Record<string, unknown> => ({
  flags: Object.fromEntries(
    Object.entries(flags).map(([key, value]) => [
      key,
      typeof value === 'boolean' ? { key, enabled: value } : { key, ...value },
    ]),
  ),
  errorsWhileComputingFlags: false,
  ...extra,
})

/**
 * A stored flag definition as PostHog's REST API returns it.
 * @param overrides - Fields to change.
 * @returns The definition.
 */
const definition = (overrides?: Record<string, unknown>): Record<string, unknown> => ({
  id: 77,
  key: 'dark-mode',
  name: 'Enable dark mode',
  active: true,
  deleted: false,
  filters: { groups: [{ properties: [], rollout_percentage: null }] },
  version: 3,
  created_at: '2026-01-01T00:00:00.000Z',
  updated_at: '2026-02-01T00:00:00.000Z',
  ...overrides,
})

/**
 * A management list answer.
 * @param results - The definitions on the page.
 * @returns The response body.
 */
const listBody = (results: unknown[]): Record<string, unknown> => ({
  count: results.length,
  next: null,
  previous: null,
  results,
})

describe('PostHog feature flags provider', () => {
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

  describe('isEnabled', () => {
    it('should return true when PostHog enables the flag for the user', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(200, flagsBody({ 'dark-mode': true })))
      const provider = createProvider()

      expect(await provider.isEnabled('dark-mode', { userId: 'user-1' })).toBe(true)
      expect(requestAt().url).toBe(FLAGS_URL)
      expect(requestAt().method).toBe('POST')
      expect(requestAt().body).toEqual({
        api_key: 'phc_test_project_key',
        distinct_id: 'user-1',
        geoip_disable: true,
        evaluation_runtime: 'server',
      })
    })

    it('should return false when PostHog disables the flag for the user', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(200, flagsBody({ 'dark-mode': false })))
      const provider = createProvider()

      expect(await provider.isEnabled('dark-mode', { userId: 'user-1' })).toBe(false)
    })

    it('should return false when the flag does not exist', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(200, flagsBody({ 'dark-mode': true })))
      const provider = createProvider()

      expect(await provider.isEnabled('nonexistent', { userId: 'user-1' })).toBe(false)
      // A name every object inherits is still an unknown flag.
      expect(await provider.isEnabled('toString', { userId: 'user-1' })).toBe(false)
    })

    it('should send context attributes as person properties', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(200, flagsBody({ 'dark-mode': true })))
      const provider = createProvider()

      await provider.isEnabled('dark-mode', {
        userId: 'user-1',
        attributes: { plan: 'pro', seats: 12, beta: true },
      })

      expect(requestAt().body).toEqual({
        api_key: 'phc_test_project_key',
        distinct_id: 'user-1',
        geoip_disable: true,
        evaluation_runtime: 'server',
        person_properties: { plan: 'pro', seats: 12, beta: true },
      })
    })

    it('should evaluate a check without a user id for the anonymous id', async () => {
      mockFetch.mockImplementation(async () => jsonResponse(200, flagsBody({ 'dark-mode': true })))

      await createProvider().isEnabled('dark-mode')
      await createProvider().isEnabled('dark-mode', { userId: '' })
      await createProvider({ anonymousDistinctId: 'guest' }).isEnabled('dark-mode', {
        attributes: { plan: 'free' },
      })

      expect(requestAt(0).body).toMatchObject({ distinct_id: 'anonymous' })
      expect(requestAt(1).body).toMatchObject({ distinct_id: 'anonymous' })
      expect(requestAt(2).body).toMatchObject({
        distinct_id: 'guest',
        person_properties: { plan: 'free' },
      })
    })

    it('should send the configured runtime and evaluation contexts', async () => {
      const timeout = vi.spyOn(AbortSignal, 'timeout')
      mockFetch.mockResolvedValueOnce(jsonResponse(200, flagsBody({ 'dark-mode': true })))
      const provider = createProvider({
        evaluationRuntime: 'all',
        evaluationContexts: ['production'],
        timeoutMs: 750,
      })

      await provider.isEnabled('dark-mode', { userId: 'user-1' })

      expect(requestAt().body).toEqual({
        api_key: 'phc_test_project_key',
        distinct_id: 'user-1',
        geoip_disable: true,
        evaluation_runtime: 'all',
        evaluation_contexts: ['production'],
      })
      expect(timeout).toHaveBeenCalledExactlyOnceWith(750)
    })

    it('should reject with the tagged config error when POSTHOG_API_KEY is missing', async () => {
      delete process.env.POSTHOG_API_KEY
      const provider = createProvider()

      const error = await rejection(provider.isEnabled('dark-mode', { userId: 'user-1' }))

      expect((error as { message?: string }).message).toContain('POSTHOG_API_KEY is not set')
      expect((error as { statusCode?: number }).statusCode).toBe(503)
      expect((error as { errorKey?: string }).errorKey).toBe('config.notConfigured')
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('should reject with a PostHogApiError when PostHog fails, and report it', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse(500, { type: 'server_error', code: 'error', detail: 'Something broke' }),
      )
      const provider = createProvider()

      const error = await rejection(provider.isEnabled('dark-mode', { userId: 'user-1' }))

      expect(error).toBeInstanceOf(PostHogApiError)
      expect((error as PostHogApiError).status).toBe(500)
      expect(mockTrackBondFailure).toHaveBeenCalledExactlyOnceWith({
        bond: 'feature-flags-posthog',
        operation: 'evaluate',
        error: { name: 'PostHogHttp500' },
        detail: 'error',
      })
    })

    it('should report a network failure and rethrow it', async () => {
      const failure = new TypeError('fetch failed')
      mockFetch.mockRejectedValueOnce(failure)
      const provider = createProvider()

      const error = await rejection(provider.isEnabled('dark-mode', { userId: 'user-1' }))

      expect(error).toBe(failure)
      expect(mockTrackBondFailure).toHaveBeenCalledExactlyOnceWith({
        bond: 'feature-flags-posthog',
        operation: 'evaluate',
        error: { name: 'PostHogError' },
      })
    })

    it('should evaluate every flag as off when PostHog is over quota', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse(200, flagsBody({}, { quotaLimited: ['feature_flags'] })),
      )
      const provider = createProvider()

      expect(await provider.isEnabled('dark-mode', { userId: 'user-1' })).toBe(false)
      expect(mockTrackBondFailure).toHaveBeenCalledExactlyOnceWith({
        bond: 'feature-flags-posthog',
        operation: 'evaluate',
        error: { name: 'PostHogQuotaLimited' },
      })
    })
  })

  describe('evaluation cache', () => {
    it('should share one request between checks for the same user', async () => {
      mockFetch.mockImplementation(async () =>
        jsonResponse(200, flagsBody({ 'dark-mode': true, 'beta-export': false })),
      )
      const provider = createProvider()

      expect(await provider.isEnabled('dark-mode', { userId: 'user-1' })).toBe(true)
      expect(await provider.isEnabled('beta-export', { userId: 'user-1' })).toBe(false)
      expect(await provider.evaluateForUser('user-1')).toEqual({
        'dark-mode': true,
        'beta-export': false,
      })

      expect(mockFetch).toHaveBeenCalledTimes(1)
    })

    it('should share one request between concurrent checks', async () => {
      mockFetch.mockImplementation(async () => jsonResponse(200, flagsBody({ 'dark-mode': true })))
      const provider = createProvider()

      const results = await Promise.all([
        provider.isEnabled('dark-mode', { userId: 'user-1' }),
        provider.isEnabled('dark-mode', { userId: 'user-1' }),
        provider.isEnabled('other', { userId: 'user-1' }),
      ])

      expect(results).toEqual([true, true, false])
      expect(mockFetch).toHaveBeenCalledTimes(1)
    })

    it('should ask again for another user or other attributes', async () => {
      mockFetch.mockImplementation(async () => jsonResponse(200, flagsBody({ 'dark-mode': true })))
      const provider = createProvider()

      await provider.isEnabled('dark-mode', { userId: 'user-1' })
      await provider.isEnabled('dark-mode', { userId: 'user-2' })
      await provider.isEnabled('dark-mode', { userId: 'user-1', attributes: { plan: 'pro' } })
      await provider.isEnabled('dark-mode', { userId: 'user-1', attributes: { plan: 'free' } })
      await provider.isEnabled('dark-mode', { userId: 'user-1', attributes: { plan: 'pro' } })

      expect(mockFetch).toHaveBeenCalledTimes(4)
    })

    it('should ask again once the cache window has passed', async () => {
      const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000)
      mockFetch.mockImplementation(async () => jsonResponse(200, flagsBody({ 'dark-mode': true })))
      const provider = createProvider()

      await provider.isEnabled('dark-mode', { userId: 'user-1' })
      now.mockReturnValue(1_000_000 + 29_999)
      await provider.isEnabled('dark-mode', { userId: 'user-1' })
      expect(mockFetch).toHaveBeenCalledTimes(1)

      now.mockReturnValue(1_000_000 + 30_000)
      await provider.isEnabled('dark-mode', { userId: 'user-1' })
      expect(mockFetch).toHaveBeenCalledTimes(2)
    })

    it('should honor a configured cache window, and none at all', async () => {
      const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000)
      mockFetch.mockImplementation(async () => jsonResponse(200, flagsBody({ 'dark-mode': true })))
      const short = createProvider({ cacheTtlMs: 5_000 })
      const uncached = createProvider({ cacheTtlMs: 0 })

      await short.isEnabled('dark-mode', { userId: 'user-1' })
      now.mockReturnValue(1_000_000 + 5_000)
      await short.isEnabled('dark-mode', { userId: 'user-1' })
      expect(mockFetch).toHaveBeenCalledTimes(2)

      await uncached.isEnabled('dark-mode', { userId: 'user-1' })
      await uncached.isEnabled('dark-mode', { userId: 'user-1' })
      expect(mockFetch).toHaveBeenCalledTimes(4)
    })

    it('should not reuse a failed evaluation', async () => {
      mockFetch
        .mockRejectedValueOnce(new TypeError('fetch failed'))
        .mockResolvedValueOnce(jsonResponse(200, flagsBody({ 'dark-mode': true })))
      const provider = createProvider()

      await expect(provider.isEnabled('dark-mode', { userId: 'user-1' })).rejects.toThrow(
        'fetch failed',
      )
      expect(await provider.isEnabled('dark-mode', { userId: 'user-1' })).toBe(true)
      expect(mockFetch).toHaveBeenCalledTimes(2)
    })

    it('should not reuse a partial evaluation', async () => {
      mockFetch
        .mockResolvedValueOnce(
          jsonResponse(200, flagsBody({ other: true }, { errorsWhileComputingFlags: true })),
        )
        .mockResolvedValueOnce(jsonResponse(200, flagsBody({ 'dark-mode': true })))
      const provider = createProvider()

      expect(await provider.isEnabled('dark-mode', { userId: 'user-1' })).toBe(false)
      expect(await provider.isEnabled('dark-mode', { userId: 'user-1' })).toBe(true)
      expect(mockFetch).toHaveBeenCalledTimes(2)
    })

    it('should forget the oldest user once 1000 users are cached', async () => {
      mockFetch.mockImplementation(async () => jsonResponse(200, flagsBody({ 'dark-mode': true })))
      const provider = createProvider()

      for (let index = 0; index <= 1000; index++) {
        await provider.isEnabled('dark-mode', { userId: `user-${index}` })
      }
      expect(mockFetch).toHaveBeenCalledTimes(1001)

      await provider.isEnabled('dark-mode', { userId: 'user-1000' })
      await provider.isEnabled('dark-mode', { userId: 'user-1' })
      expect(mockFetch).toHaveBeenCalledTimes(1001)

      await provider.isEnabled('dark-mode', { userId: 'user-0' })
      expect(mockFetch).toHaveBeenCalledTimes(1002)
    })

    it('should ask again after setFlag and deleteFlag', async () => {
      mockFetch.mockImplementation(async (input, init) => {
        if (String(input) === FLAGS_URL) return jsonResponse(200, flagsBody({ 'dark-mode': true }))
        if (init?.method === 'GET') return jsonResponse(200, listBody([definition()]))
        return jsonResponse(200, definition())
      })
      const provider = createProvider()
      const evaluations = (): number =>
        mockFetch.mock.calls.filter(([input]) => String(input) === FLAGS_URL).length

      await provider.isEnabled('dark-mode', { userId: 'user-1' })
      await provider.isEnabled('dark-mode', { userId: 'user-1' })
      expect(evaluations()).toBe(1)

      await provider.setFlag({ name: 'dark-mode', enabled: false })
      await provider.isEnabled('dark-mode', { userId: 'user-1' })
      expect(evaluations()).toBe(2)

      await provider.deleteFlag('dark-mode')
      await provider.isEnabled('dark-mode', { userId: 'user-1' })
      expect(evaluations()).toBe(3)
    })
  })

  describe('evaluateForUser', () => {
    it('should evaluate all flags for a user', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse(200, flagsBody({ 'flag-a': true, 'flag-b': false })),
      )
      const provider = createProvider()

      const result = await provider.evaluateForUser('user-1')

      expect(result).toEqual({ 'flag-a': true, 'flag-b': false })
      expect(requestAt().body).toEqual({
        api_key: 'phc_test_project_key',
        distinct_id: 'user-1',
        geoip_disable: true,
        evaluation_runtime: 'server',
      })
    })

    it('should filter to specific flags when provided, leaving out unknown ones', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse(200, flagsBody({ 'flag-a': true, 'flag-b': false, 'flag-c': true })),
      )
      const provider = createProvider()

      const result = await provider.evaluateForUser('user-1', ['flag-b', 'flag-a', 'nonexistent'])

      expect(result).toEqual({ 'flag-b': false, 'flag-a': true })
    })

    it('should return all flags for an empty flag list', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(200, flagsBody({ 'flag-a': true })))
      const provider = createProvider()

      expect(await provider.evaluateForUser('user-1', [])).toEqual({ 'flag-a': true })
    })

    it('should return an empty map when PostHog has no flags', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(200, flagsBody({})))
      const provider = createProvider()

      expect(await provider.evaluateForUser('user-1')).toEqual({})
    })
  })

  describe('evaluate and evaluateAll', () => {
    const multivariate = flagsBody({
      'checkout-experiment': {
        enabled: true,
        variant: 'one-page',
        reason: { code: 'condition_match', condition_index: 0 },
        metadata: { id: 2, version: 4, payload: '{"steps":1}' },
      },
      'dark-mode': false,
    })

    it('should return the variant and decoded payload of a flag', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(200, multivariate))
      const provider = createProvider()

      const result = await provider.evaluate('checkout-experiment', { userId: 'user-1' })

      expect(result).toEqual({
        key: 'checkout-experiment',
        enabled: true,
        variant: 'one-page',
        payload: { steps: 1 },
        reason: 'condition_match',
      })
    })

    it('should return a disabled evaluation for an unknown flag', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(200, multivariate))
      const provider = createProvider()

      expect(await provider.evaluate('nonexistent', { userId: 'user-1' })).toEqual({
        key: 'nonexistent',
        enabled: false,
      })
    })

    it('should return every evaluated flag', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(200, multivariate))
      const provider = createProvider()

      const all = await provider.evaluateAll({ userId: 'user-1' })

      expect(Object.keys(all)).toEqual(['checkout-experiment', 'dark-mode'])
      expect(all['dark-mode']).toEqual({ key: 'dark-mode', enabled: false })
    })

    it('should hand out copies, so a caller cannot change the cached result', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(200, multivariate))
      const provider = createProvider()

      const first = await provider.evaluate('checkout-experiment', { userId: 'user-1' })
      ;(first.payload as { steps: number }).steps = 99
      first.enabled = false
      const all = await provider.evaluateAll({ userId: 'user-1' })
      all['checkout-experiment'].enabled = false

      expect(await provider.evaluate('checkout-experiment', { userId: 'user-1' })).toMatchObject({
        enabled: true,
        payload: { steps: 1 },
      })
      expect(mockFetch).toHaveBeenCalledTimes(1)
    })
  })

  describe('getFlag', () => {
    it('should return null when the flag does not exist', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(200, listBody([])))
      const provider = createProvider()

      expect(await provider.getFlag('nonexistent')).toBeNull()
      expect(requestAt().url).toBe(`${MANAGEMENT_URL}?limit=100&offset=0&key=nonexistent`)
      expect(requestAt().method).toBe('GET')
      expect(requestAt().headers.get('authorization')).toBe('Bearer phx_test_personal_key')
    })

    it('should return null when PostHog only has the key in another case', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse(200, listBody([definition({ key: 'Dark-Mode' })])),
      )
      const provider = createProvider()

      expect(await provider.getFlag('dark-mode')).toBeNull()
    })

    it('should return the flag definition', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(200, listBody([definition()])))
      const provider = createProvider()

      const flag = await provider.getFlag('dark-mode')

      expect(flag).toEqual({
        name: 'dark-mode',
        enabled: true,
        description: 'Enable dark mode',
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
        updatedAt: new Date('2026-02-01T00:00:00.000Z'),
      })
      expect(flag?.createdAt).toBeInstanceOf(Date)
    })

    it('should leave out an empty description and fall back to the creation time', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse(200, listBody([definition({ name: '', active: false, updated_at: null })])),
      )
      const provider = createProvider()

      expect(await provider.getFlag('dark-mode')).toEqual({
        name: 'dark-mode',
        enabled: false,
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
        updatedAt: new Date('2026-01-01T00:00:00.000Z'),
      })
    })

    it('should read one release condition as rules and percentage', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse(
          200,
          listBody([
            definition({
              filters: {
                groups: [
                  {
                    properties: [
                      { key: 'plan', value: 'pro', operator: 'exact', type: 'person' },
                      { key: 'country', value: ['US', 'CA'], operator: 'exact', type: 'person' },
                      { key: 'tier', value: 'free', operator: 'is_not', type: 'person' },
                      { key: 'region', value: ['CN', 'RU'], operator: 'is_not', type: 'person' },
                      { key: 'age', value: 18, operator: 'gt', type: 'person' },
                      { key: 'seats', value: 5, operator: 'lt', type: 'person' },
                      { key: 'beta', value: true, type: 'person' },
                    ],
                    rollout_percentage: 25,
                  },
                ],
              },
            }),
          ]),
        ),
      )
      const provider = createProvider()

      const flag = await provider.getFlag('dark-mode')

      expect(flag?.rules).toEqual([
        { attribute: 'plan', operator: 'eq', value: 'pro' },
        { attribute: 'country', operator: 'in', value: ['US', 'CA'] },
        { attribute: 'tier', operator: 'neq', value: 'free' },
        { attribute: 'region', operator: 'notIn', value: ['CN', 'RU'] },
        { attribute: 'age', operator: 'gt', value: 18 },
        { attribute: 'seats', operator: 'lt', value: 5 },
        { attribute: 'beta', operator: 'eq', value: true },
      ])
      expect(flag?.percentage).toBe(25)
    })

    it.each([
      [
        'several release conditions',
        {
          groups: [
            { properties: [], rollout_percentage: 10 },
            { properties: [], rollout_percentage: 20 },
          ],
        },
      ],
      [
        'a forced variant',
        { groups: [{ properties: [], rollout_percentage: 10, variant: 'control' }] },
      ],
      [
        'a cohort condition',
        {
          groups: [
            {
              properties: [{ key: 'id', value: 9, operator: 'in', type: 'cohort' }],
              rollout_percentage: 10,
            },
          ],
        },
      ],
      [
        'an operator the core does not have',
        {
          groups: [
            {
              properties: [
                { key: 'email', value: '@example.com', operator: 'icontains', type: 'person' },
              ],
              rollout_percentage: 10,
            },
          ],
        },
      ],
      ['no release conditions', { groups: [] }],
      ['a document without groups', { version: 2, rules: [] }],
    ])('should leave out rules and percentage for %s', async (_label, filters) => {
      mockFetch.mockResolvedValueOnce(jsonResponse(200, listBody([definition({ filters })])))
      const provider = createProvider()

      const flag = await provider.getFlag('dark-mode')

      expect(flag).not.toBeNull()
      expect(flag).not.toHaveProperty('rules')
      expect(flag).not.toHaveProperty('percentage')
    })

    it('should reject with the tagged config error when the personal API key is missing', async () => {
      delete process.env.POSTHOG_PERSONAL_API_KEY
      const provider = createProvider()

      const error = await rejection(provider.getFlag('dark-mode'))

      expect((error as { message?: string }).message).toContain(
        'POSTHOG_PERSONAL_API_KEY is not set',
      )
      expect((error as { statusCode?: number }).statusCode).toBe(503)
      expect((error as { errorKey?: string }).errorKey).toBe('config.notConfigured')
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('should reject with the tagged config error when the project id is missing', async () => {
      delete process.env.POSTHOG_PROJECT_ID
      const provider = createProvider()

      const error = await rejection(provider.getFlag('dark-mode'))

      expect((error as { message?: string }).message).toContain('POSTHOG_PROJECT_ID is not set')
      expect((error as { errorKey?: string }).errorKey).toBe('config.notConfigured')
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('should use the configured project id', async () => {
      delete process.env.POSTHOG_PROJECT_ID
      mockFetch.mockResolvedValueOnce(jsonResponse(200, listBody([])))
      const provider = createProvider({ projectId: '99' })

      await provider.getFlag('dark-mode')

      expect(requestAt().url).toBe(
        'https://us.posthog.com/api/projects/99/feature_flags/?limit=100&offset=0&key=dark-mode',
      )
    })
  })

  describe('getAllFlags', () => {
    it('should return all flags sorted by name', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse(
          200,
          listBody([
            definition({ id: 2, key: 'beta' }),
            definition({ id: 3, key: 'gamma', deleted: true }),
            definition({ id: 1, key: 'alpha' }),
          ]),
        ),
      )
      const provider = createProvider()

      const flags = await provider.getAllFlags()

      expect(flags.map((flag) => flag.name)).toEqual(['alpha', 'beta'])
      expect(requestAt().url).toBe(`${MANAGEMENT_URL}?limit=100&offset=0`)
    })

    it('should return an empty array when no flags exist', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(200, listBody([])))
      const provider = createProvider()

      expect(await provider.getAllFlags()).toEqual([])
    })

    it('should reject with a PostHogApiError when PostHog refuses the key', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse(401, {
          type: 'authentication_error',
          code: 'authentication_failed',
          detail: 'Invalid Personal API key.',
          attr: null,
        }),
      )
      const provider = createProvider()

      const error = await rejection(provider.getAllFlags())

      expect(error).toBeInstanceOf(PostHogApiError)
      expect((error as PostHogApiError).status).toBe(401)
      expect(mockTrackBondFailure).toHaveBeenCalledExactlyOnceWith({
        bond: 'feature-flags-posthog',
        operation: 'listFlags',
        error: { name: 'PostHogHttp401' },
        detail: 'authentication_failed',
      })
    })
  })

  describe('setFlag', () => {
    it('should create a new flag', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(200, listBody([]))).mockResolvedValueOnce(
        jsonResponse(
          201,
          definition({
            id: 90,
            key: 'new-feature',
            name: 'A new feature',
            filters: { groups: [{ properties: [], rollout_percentage: 50 }] },
            version: 1,
          }),
        ),
      )
      const provider = createProvider()

      const result = await provider.setFlag({
        name: 'new-feature',
        enabled: true,
        description: 'A new feature',
        percentage: 50,
      })

      expect(mockFetch).toHaveBeenCalledTimes(2)
      expect(requestAt(0).url).toBe(`${MANAGEMENT_URL}?limit=100&offset=0&key=new-feature`)
      expect(requestAt(1).url).toBe(MANAGEMENT_URL)
      expect(requestAt(1).method).toBe('POST')
      expect(requestAt(1).headers.get('authorization')).toBe('Bearer phx_test_personal_key')
      expect(requestAt(1).body).toEqual({
        key: 'new-feature',
        name: 'A new feature',
        active: true,
        filters: { groups: [{ properties: [], rollout_percentage: 50 }] },
      })
      expect(result).toEqual({
        name: 'new-feature',
        enabled: true,
        description: 'A new feature',
        percentage: 50,
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
        updatedAt: new Date('2026-02-01T00:00:00.000Z'),
      })
    })

    it('should create a flag for everyone when no targeting is given', async () => {
      mockFetch
        .mockResolvedValueOnce(jsonResponse(200, listBody([])))
        .mockResolvedValueOnce(jsonResponse(201, definition({ key: 'plain', name: '' })))
      const provider = createProvider()

      await provider.setFlag({ name: 'plain', enabled: false })

      expect(requestAt(1).body).toEqual({
        key: 'plain',
        name: '',
        active: false,
        filters: { groups: [{ properties: [], rollout_percentage: null }] },
      })
    })

    it('should write rules as person property conditions', async () => {
      mockFetch
        .mockResolvedValueOnce(jsonResponse(200, listBody([])))
        .mockResolvedValueOnce(jsonResponse(201, definition({ key: 'targeted' })))
      const provider = createProvider()

      await provider.setFlag({
        name: 'targeted',
        enabled: true,
        percentage: 0,
        rules: [
          { attribute: 'plan', operator: 'eq', value: 'pro' },
          { attribute: 'tier', operator: 'neq', value: 'free' },
          { attribute: 'country', operator: 'in', value: ['US', 'CA'] },
          { attribute: 'region', operator: 'notIn', value: ['CN', 'RU'] },
          { attribute: 'age', operator: 'gt', value: 18 },
          { attribute: 'seats', operator: 'lt', value: 5 },
          { attribute: 'beta', operator: 'eq', value: true },
        ],
      })

      expect(requestAt(1).body).toMatchObject({
        filters: {
          groups: [
            {
              properties: [
                { key: 'plan', value: 'pro', operator: 'exact', type: 'person' },
                { key: 'tier', value: 'free', operator: 'is_not', type: 'person' },
                { key: 'country', value: ['US', 'CA'], operator: 'exact', type: 'person' },
                { key: 'region', value: ['CN', 'RU'], operator: 'is_not', type: 'person' },
                { key: 'age', value: 18, operator: 'gt', type: 'person' },
                { key: 'seats', value: 5, operator: 'lt', type: 'person' },
                { key: 'beta', value: true, operator: 'exact', type: 'person' },
              ],
              rollout_percentage: 0,
            },
          ],
        },
      })
    })

    it('should update an existing flag without touching unchanged targeting', async () => {
      mockFetch
        .mockResolvedValueOnce(jsonResponse(200, listBody([definition()])))
        .mockResolvedValueOnce(
          jsonResponse(200, definition({ active: false, name: 'Updated', version: 4 })),
        )
      const provider = createProvider()

      const result = await provider.setFlag({
        name: 'dark-mode',
        enabled: false,
        description: 'Updated',
      })

      expect(requestAt(1).url).toBe(`${MANAGEMENT_URL}77/`)
      expect(requestAt(1).method).toBe('PATCH')
      expect(requestAt(1).body).toEqual({ active: false, name: 'Updated', version: 3 })
      expect(result.enabled).toBe(false)
      expect(result.description).toBe('Updated')
    })

    it('should clear the description when an update gives none', async () => {
      mockFetch
        .mockResolvedValueOnce(jsonResponse(200, listBody([definition({ version: null })])))
        .mockResolvedValueOnce(jsonResponse(200, definition({ name: '' })))
      const provider = createProvider()

      const result = await provider.setFlag({ name: 'dark-mode', enabled: true })

      // No stored version to send back either.
      expect(requestAt(1).body).toEqual({ active: true, name: '' })
      expect(result).not.toHaveProperty('description')
    })

    it('should replace the release conditions when targeting changes, keeping the rest', async () => {
      const filters = {
        groups: [{ properties: [], rollout_percentage: 10 }],
        multivariate: {
          variants: [
            { key: 'control', rollout_percentage: 50 },
            { key: 'test', rollout_percentage: 50 },
          ],
        },
        payloads: { test: '{"color":"blue"}' },
      }
      mockFetch
        .mockResolvedValueOnce(jsonResponse(200, listBody([definition({ filters })])))
        .mockResolvedValueOnce(jsonResponse(200, definition()))
      const provider = createProvider()

      await provider.setFlag({
        name: 'dark-mode',
        enabled: true,
        percentage: 60,
        rules: [{ attribute: 'plan', operator: 'eq', value: 'pro' }],
      })

      expect(requestAt(1).body).toEqual({
        active: true,
        name: '',
        version: 3,
        filters: {
          groups: [
            {
              properties: [{ key: 'plan', value: 'pro', operator: 'exact', type: 'person' }],
              rollout_percentage: 60,
            },
          ],
          multivariate: filters.multivariate,
          payloads: filters.payloads,
        },
      })
    })

    it('should not rewrite targeting that is the same in another key order', async () => {
      mockFetch
        .mockResolvedValueOnce(
          jsonResponse(
            200,
            listBody([
              definition({
                filters: {
                  groups: [
                    {
                      properties: [
                        { key: 'plan', value: 'pro', operator: 'exact', type: 'person' },
                      ],
                      rollout_percentage: 25,
                    },
                  ],
                },
              }),
            ]),
          ),
        )
        .mockResolvedValueOnce(jsonResponse(200, definition()))
      const provider = createProvider()

      await provider.setFlag({
        name: 'dark-mode',
        enabled: true,
        percentage: 25,
        rules: [{ value: 'pro', operator: 'eq', attribute: 'plan' }],
      })

      expect(requestAt(1).body).not.toHaveProperty('filters')
    })

    it('should keep targeting the core cannot express when a flag is only toggled', async () => {
      const filters = {
        groups: [
          {
            properties: [{ key: 'id', value: 9, operator: 'in', type: 'cohort' }],
            rollout_percentage: 100,
          },
          { properties: [], rollout_percentage: 5 },
        ],
      }
      mockFetch.mockImplementation(async (_input, init) => {
        if (init?.method === 'GET') return jsonResponse(200, listBody([definition({ filters })]))
        return jsonResponse(200, definition({ filters, active: false }))
      })
      const provider = createProvider()

      const flag = await provider.getFlag('dark-mode')
      if (!flag) throw new Error('unreachable')
      await provider.setFlag({ ...flag, enabled: false })

      expect(requestAt(2).method).toBe('PATCH')
      expect(requestAt(2).body).toEqual({
        active: false,
        name: 'Enable dark mode',
        version: 3,
      })
    })

    it('should replace targeting the core cannot express when rules are given', async () => {
      const filters = {
        groups: [
          { properties: [], rollout_percentage: 10 },
          { properties: [], rollout_percentage: 20 },
        ],
      }
      mockFetch
        .mockResolvedValueOnce(jsonResponse(200, listBody([definition({ filters })])))
        .mockResolvedValueOnce(jsonResponse(200, definition()))
      const provider = createProvider()

      await provider.setFlag({ name: 'dark-mode', enabled: true, percentage: 75 })

      expect(requestAt(1).body).toMatchObject({
        filters: { groups: [{ properties: [], rollout_percentage: 75 }] },
      })
    })

    it.each([
      ['a non-list value for in', { attribute: 'country', operator: 'in', value: 'US' }],
      ['a list holding an object', { attribute: 'country', operator: 'notIn', value: [{}] }],
      ['a list value for eq', { attribute: 'plan', operator: 'eq', value: ['pro'] }],
      ['an object value for neq', { attribute: 'plan', operator: 'neq', value: { a: 1 } }],
      ['a missing value', { attribute: 'plan', operator: 'eq', value: undefined }],
      ['a null value', { attribute: 'plan', operator: 'eq', value: null }],
      ['a string value for gt', { attribute: 'age', operator: 'gt', value: '18' }],
      ['a non-finite value for lt', { attribute: 'age', operator: 'lt', value: Number.NaN }],
    ] as const)('should refuse %s before any request', async (_label, rule) => {
      const provider = createProvider()

      const error = await rejection(
        provider.setFlag({ name: 'dark-mode', enabled: true, rules: [rule] }),
      )

      expect(error).toBeInstanceOf(TypeError)
      expect((error as Error).message).toContain(`"${rule.attribute}" (${rule.operator})`)
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it.each([Number.NaN, Number.POSITIVE_INFINITY, -1, 100.5])(
      'should refuse percentage %s before any request',
      async (percentage) => {
        const provider = createProvider()

        const error = await rejection(
          provider.setFlag({ name: 'dark-mode', enabled: true, percentage }),
        )

        expect(error).toBeInstanceOf(RangeError)
        expect((error as Error).message).toContain('between 0 and 100')
        expect(mockFetch).not.toHaveBeenCalled()
      },
    )

    it('should surface a concurrent edit as a PostHogApiError', async () => {
      mockFetch
        .mockResolvedValueOnce(jsonResponse(200, listBody([definition()])))
        .mockResolvedValueOnce(
          jsonResponse(409, {
            type: 'server_error',
            code: 'conflict',
            detail: 'The feature flag was updated by someone else.',
            attr: null,
          }),
        )
      const provider = createProvider()

      const error = await rejection(provider.setFlag({ name: 'dark-mode', enabled: false }))

      expect(error).toBeInstanceOf(PostHogApiError)
      expect((error as PostHogApiError).status).toBe(409)
      expect(mockTrackBondFailure).toHaveBeenCalledExactlyOnceWith({
        bond: 'feature-flags-posthog',
        operation: 'updateFlag',
        error: { name: 'PostHogHttp409' },
        detail: 'conflict',
      })
    })

    it('should reject with the tagged config error when the personal API key is missing', async () => {
      delete process.env.POSTHOG_PERSONAL_API_KEY
      const provider = createProvider()

      const error = await rejection(provider.setFlag({ name: 'dark-mode', enabled: true }))

      expect((error as { errorKey?: string }).errorKey).toBe('config.notConfigured')
      expect(mockFetch).not.toHaveBeenCalled()
    })
  })

  describe('deleteFlag', () => {
    it('should soft-delete an existing flag', async () => {
      mockFetch
        .mockResolvedValueOnce(jsonResponse(200, listBody([definition()])))
        .mockResolvedValueOnce(jsonResponse(200, definition({ deleted: true })))
      const provider = createProvider()

      await provider.deleteFlag('dark-mode')

      expect(mockFetch).toHaveBeenCalledTimes(2)
      expect(requestAt(0).url).toBe(`${MANAGEMENT_URL}?limit=100&offset=0&key=dark-mode`)
      expect(requestAt(1).url).toBe(`${MANAGEMENT_URL}77/`)
      // PostHog answers a hard DELETE with 405.
      expect(requestAt(1).method).toBe('PATCH')
      expect(requestAt(1).body).toEqual({ deleted: true, version: 3 })
    })

    it('should throw when the flag does not exist', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(200, listBody([])))
      const provider = createProvider()

      await expect(provider.deleteFlag('nonexistent')).rejects.toThrow(
        'Feature flag not found: nonexistent',
      )
      expect(mockFetch).toHaveBeenCalledTimes(1)
    })
  })

  describe('provider export', () => {
    it('should export a lazy provider instance', async () => {
      const { provider: lazyProvider } = await import('../provider.js')

      expect(lazyProvider).toBeDefined()
      expect(typeof lazyProvider.isEnabled).toBe('function')
      expect(typeof lazyProvider.getFlag).toBe('function')
      expect(typeof lazyProvider.setFlag).toBe('function')
      expect(typeof lazyProvider.getAllFlags).toBe('function')
      expect(typeof lazyProvider.deleteFlag).toBe('function')
      expect(typeof lazyProvider.evaluateForUser).toBe('function')
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('should evaluate through the lazy provider with keys resolved after import', async () => {
      delete process.env.POSTHOG_API_KEY
      const { provider: lazyProvider } = await import('../provider.js')
      process.env.POSTHOG_API_KEY = 'phc_late_resolved_key'
      mockFetch.mockResolvedValueOnce(jsonResponse(200, flagsBody({ 'dark-mode': true })))

      expect(await lazyProvider.isEnabled('dark-mode', { userId: 'lazy-user' })).toBe(true)
      expect(requestAt().body).toMatchObject({
        api_key: 'phc_late_resolved_key',
        distinct_id: 'lazy-user',
      })
    })
  })

  describe('index exports', () => {
    it('should export all expected items', async () => {
      const exports = await import('../index.js')

      expect(exports.provider).toBeDefined()
      expect(typeof exports.createProvider).toBe('function')
      expect(typeof exports.getClient).toBe('function')
      expect(exports.PostHogApiError).toBeDefined()
      expect(exports.POSTHOG_DEFAULT_BASE_URL).toBe('https://us.i.posthog.com')
      expect(exports.POSTHOG_DEFAULT_PRIVATE_API_URL).toBe('https://us.posthog.com')
      expect(exports.featureFlagsPosthogSecretDefinitions.map((d) => d.key)).toEqual([
        'POSTHOG_API_KEY',
        'POSTHOG_PERSONAL_API_KEY',
        'POSTHOG_PROJECT_ID',
        'POSTHOG_HOST',
      ])
    })

    it('should register its secrets in the @molecule/api-secrets registry', async () => {
      await import('../index.js')
      const { getSecretDefinition } = await import('@molecule/api-secrets')

      expect(getSecretDefinition('POSTHOG_API_KEY')?.required).toBe(true)
      expect(getSecretDefinition('POSTHOG_PERSONAL_API_KEY')?.required).toBe(false)
      expect(getSecretDefinition('POSTHOG_PROJECT_ID')?.required).toBe(false)
      expect(getSecretDefinition('POSTHOG_HOST')?.required).toBe(false)
    })

    it('should keep the keys shared with the PostHog analytics bond identical to it', async () => {
      const { featureFlagsPosthogSecretDefinitions } = await import('../secrets.js')
      const byKey = new Map(featureFlagsPosthogSecretDefinitions.map((d) => [d.key, d]))

      expect(byKey.get('POSTHOG_API_KEY')).toEqual({
        key: 'POSTHOG_API_KEY',
        description:
          'PostHog project API key — Copy the Project API key from PostHog → Project settings.',
        helpUrl: 'https://app.posthog.com/settings/project',
        required: true,
        example: 'phc_...',
      })
      expect(byKey.get('POSTHOG_HOST')).toEqual({
        key: 'POSTHOG_HOST',
        description:
          'PostHog host — Origin of your PostHog instance (US cloud, EU cloud, or self-hosted).',
        required: false,
        example: 'https://us.i.posthog.com',
        default: 'https://app.posthog.com',
      })
    })
  })
})
