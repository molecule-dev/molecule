/**
 * Tests for the LaunchDarkly feature flags provider, end to end over a
 * mocked `fetch`: local evaluation from the polled payload, and flag
 * management over the REST API v2.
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

import type { FeatureFlagProvider, FeatureFlagUpdate } from '@molecule/api-feature-flags'

import { LaunchDarklyApiError } from '../errors.js'
import { createProvider } from '../provider.js'
import type { LaunchDarklyFlagConfig } from '../types.js'
import type { ApiEnvironment, ApiFlag, SdkFlag } from '../wire.js'

const mockFetch = vi.fn<(input: string | URL | Request, init?: RequestInit) => Promise<Response>>()

const ENV_KEYS = [
  'LAUNCHDARKLY_SDK_KEY',
  'LAUNCHDARKLY_API_KEY',
  'LAUNCHDARKLY_PROJECT_KEY',
  'LAUNCHDARKLY_ENV_KEY',
  'LAUNCHDARKLY_BASE_URL',
  'LAUNCHDARKLY_API_BASE_URL',
]

const CONFIG: LaunchDarklyFlagConfig = {
  sdkKey: 'sdk-test-key',
  apiKey: 'api-test-token',
  projectKey: 'default',
  environmentKey: 'production',
}

const SDK_URL = 'https://sdk.launchdarkly.com/sdk/latest-all'
const FLAGS_URL = 'https://app.launchdarkly.com/api/v2/flags/default'

const CREATED = 1_700_000_000_000
const MODIFIED = 1_700_000_500_000
const SAVED = 1_700_000_900_000

/**
 * Builds a JSON response.
 * @param status - HTTP status.
 * @param body - JSON body.
 * @param headers - Extra headers.
 * @returns The response.
 */
const json = (status: number, body: unknown, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  })

/** LaunchDarkly's 404 body. */
const notFound = (): Response => json(404, { code: 'not_found', message: 'Unknown resource' })

/**
 * Reads one request the bond made.
 * @param index - Which fetch call, in order.
 * @returns The URL, method, headers and parsed JSON body of that call.
 */
const requestAt = (
  index: number,
): { url: string; method: string | undefined; headers: Headers; body: unknown } => {
  const call = mockFetch.mock.calls[index]
  if (!call) throw new Error(`fetch call ${index} was not made`)
  const [input, init = {}] = call
  return {
    url: String(input),
    method: init.method,
    headers: new Headers(init.headers),
    body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined,
  }
}

/**
 * The method and URL of every request made so far.
 * @returns `METHOD url` lines.
 */
const requestLines = (): string[] =>
  mockFetch.mock.calls.map(([input, init]) => `${init?.method ?? 'GET'} ${String(input)}`)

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
 * A boolean SDK flag: variation 0 is `true`, 1 is `false`.
 * @param overrides - Fields to replace.
 * @returns The flag.
 */
const sdkFlag = (overrides: SdkFlag = {}): SdkFlag => ({
  on: true,
  salt: 'salt',
  variations: [true, false],
  offVariation: 1,
  fallthrough: { variation: 0 },
  ...overrides,
})

/** The environment's flags as the SDK endpoint delivers them. */
const SDK_FLAGS: Record<string, SdkFlag> = {
  'new-dashboard': sdkFlag({
    rules: [{ clauses: [{ attribute: 'plan', op: 'in', values: ['pro'] }], variation: 0 }],
    fallthrough: { variation: 1 },
  }),
  'kill-switch': sdkFlag({ on: false }),
  'banner-color': sdkFlag({ variations: ['blue', 'green'] }),
  vip: sdkFlag({
    targets: [{ values: ['user-123'], variation: 0 }],
    fallthrough: { variation: 1 },
  }),
  gone: sdkFlag({ deleted: true }),
}

/**
 * The SDK endpoint's answer.
 * @param flags - Flags by key.
 * @param etag - The entity tag.
 * @returns The response.
 */
const sdkResponse = (flags: Record<string, SdkFlag> = SDK_FLAGS, etag = '"v1"'): Response =>
  json(200, { flags, segments: {} }, { ETag: etag })

/**
 * A flag as the REST API returns it, with a `production` environment.
 * @param environment - The environment's configuration.
 * @param overrides - Flag-level fields to replace.
 * @returns The flag.
 */
const apiFlag = (environment: ApiEnvironment = {}, overrides: ApiFlag = {}): ApiFlag => ({
  key: 'new-dashboard',
  description: '',
  creationDate: CREATED,
  archived: false,
  variations: [
    { _id: 'vt', value: true },
    { _id: 'vf', value: false },
  ],
  environments: {
    production: {
      on: false,
      lastModified: MODIFIED,
      offVariation: 1,
      fallthrough: { variation: 0 },
      rules: [],
      ...environment,
    },
  },
  ...overrides,
})

let provider: FeatureFlagProvider

beforeEach(() => {
  vi.stubGlobal('fetch', mockFetch)
  for (const key of ENV_KEYS) vi.stubEnv(key, '')
  provider = createProvider(CONFIG)
})

afterEach(() => {
  vi.resetAllMocks()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

describe('isEnabled', () => {
  it('evaluates every check locally from one poll of the SDK endpoint', async () => {
    mockFetch.mockResolvedValueOnce(sdkResponse())

    expect(
      await provider.isEnabled('new-dashboard', { userId: 'u1', attributes: { plan: 'pro' } }),
    ).toBe(true)
    expect(
      await provider.isEnabled('new-dashboard', { userId: 'u1', attributes: { plan: 'free' } }),
    ).toBe(false)
    expect(await provider.isEnabled('new-dashboard', { userId: 'u1' })).toBe(false)
    expect(await provider.isEnabled('kill-switch', { userId: 'u1' })).toBe(false)
    expect(await provider.isEnabled('banner-color', { userId: 'u1' })).toBe(false)
    expect(await provider.isEnabled('vip', { userId: 'user-123' })).toBe(true)
    expect(await provider.isEnabled('vip', { userId: 'user-456' })).toBe(false)
    expect(await provider.isEnabled('gone')).toBe(false)
    expect(await provider.isEnabled('unknown')).toBe(false)

    expect(requestLines()).toEqual([`GET ${SDK_URL}`])
    expect(requestAt(0).headers.get('Authorization')).toBe('sdk-test-key')
  })

  it('rejects when LaunchDarkly has never been reached, instead of answering false', async () => {
    mockFetch.mockResolvedValueOnce(json(401, { code: 'unauthorized', message: 'Invalid SDK key' }))
    const error = await rejection(provider.isEnabled('new-dashboard', { userId: 'u1' }))
    expect(error).toBeInstanceOf(LaunchDarklyApiError)
    expect(error).toMatchObject({ status: 401, code: 'unauthorized' })
  })

  it('keeps answering from the last fetched flags when a later refresh fails', async () => {
    const short = createProvider({ ...CONFIG, cacheTtlMs: 0 })
    mockFetch
      .mockResolvedValueOnce(sdkResponse())
      .mockRejectedValueOnce(new TypeError('fetch failed'))
    expect(await short.isEnabled('vip', { userId: 'user-123' })).toBe(true)
    expect(await short.isEnabled('vip', { userId: 'user-123' })).toBe(true)
    expect(mockFetch).toHaveBeenCalledTimes(2)
    expect(mockLogger.warn).toHaveBeenCalledTimes(1)
  })

  it('needs only the SDK key, and rejects with the config-missing error without it', async () => {
    const evaluationOnly = createProvider({ sdkKey: 'sdk-only' })
    mockFetch.mockResolvedValueOnce(sdkResponse())
    expect(await evaluationOnly.isEnabled('vip', { userId: 'user-123' })).toBe(true)

    const unconfigured = createProvider()
    await expect(unconfigured.isEnabled('vip')).rejects.toMatchObject({
      statusCode: 503,
      errorKey: 'config.notConfigured',
    })
    expect(mockFetch).toHaveBeenCalledTimes(1)
  })

  it('reads the SDK key from the environment at call time', async () => {
    const fromEnv = createProvider()
    vi.stubEnv('LAUNCHDARKLY_SDK_KEY', 'sdk-late-secret')
    mockFetch.mockResolvedValueOnce(sdkResponse())
    await fromEnv.isEnabled('vip')
    expect(requestAt(0).headers.get('Authorization')).toBe('sdk-late-secret')
  })
})

describe('evaluateForUser', () => {
  it('evaluates every live flag for the user', async () => {
    mockFetch.mockResolvedValueOnce(sdkResponse())
    await expect(provider.evaluateForUser('user-123')).resolves.toEqual({
      'new-dashboard': false,
      'kill-switch': false,
      'banner-color': false,
      vip: true,
    })
  })

  it('evaluates only the named flags that exist', async () => {
    mockFetch.mockResolvedValueOnce(sdkResponse())
    await expect(
      provider.evaluateForUser('user-123', ['vip', 'unknown', 'gone', 'kill-switch']),
    ).resolves.toEqual({
      vip: true,
      'kill-switch': false,
    })
    await expect(provider.evaluateForUser('user-456', [])).resolves.toEqual({
      'new-dashboard': false,
      'kill-switch': false,
      'banner-color': false,
      vip: false,
    })
    expect(mockFetch).toHaveBeenCalledTimes(1)
  })
})

describe('getFlag', () => {
  it('reads the flag in the managed environment', async () => {
    mockFetch.mockResolvedValueOnce(
      json(
        200,
        apiFlag(
          {
            on: true,
            rules: [
              {
                clauses: [{ contextKind: 'user', attribute: 'plan', op: 'in', values: ['pro'] }],
                variation: 0,
              },
            ],
            fallthrough: { variation: 1 },
          },
          { description: 'New dashboard' },
        ),
      ),
    )
    await expect(provider.getFlag('new-dashboard')).resolves.toEqual({
      name: 'new-dashboard',
      enabled: true,
      description: 'New dashboard',
      rules: [{ attribute: 'plan', operator: 'eq', value: 'pro' }],
      createdAt: new Date(CREATED),
      updatedAt: new Date(MODIFIED),
    })
    expect(requestLines()).toEqual([`GET ${FLAGS_URL}/new-dashboard?env=production`])
    expect(requestAt(0).headers.get('Authorization')).toBe('api-test-token')
  })

  it('returns null for an unknown or archived flag', async () => {
    mockFetch.mockResolvedValueOnce(notFound())
    await expect(provider.getFlag('missing')).resolves.toBe(null)
    mockFetch.mockResolvedValueOnce(json(200, apiFlag({}, { archived: true })))
    await expect(provider.getFlag('new-dashboard')).resolves.toBe(null)
  })

  it.each(['', '.', '..', '\uD800'])(
    'returns null without a request for the name %j',
    async (name) => {
      await expect(provider.getFlag(name)).resolves.toBe(null)
      expect(mockFetch).not.toHaveBeenCalled()
    },
  )

  it('throws when LaunchDarkly returns no such environment', async () => {
    mockFetch.mockResolvedValueOnce(json(200, apiFlag({}, { environments: { staging: {} } })))
    await expect(provider.getFlag('new-dashboard')).rejects.toThrow(
      /no "production" environment for flag "new-dashboard"\. Set LAUNCHDARKLY_ENV_KEY/,
    )
  })

  it('needs the management settings, and evaluation keeps working without them', async () => {
    const evaluationOnly = createProvider({ sdkKey: 'sdk-only' })
    const error = await rejection(evaluationOnly.getFlag(''))
    expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
    expect((error as Error).message).toContain('LAUNCHDARKLY_API_KEY is not set')
    expect(mockTrackBondFailure).toHaveBeenCalledWith({
      bond: 'feature-flags-launchdarkly',
      operation: 'getFlag',
      error: { name: 'LaunchDarklyConfigError' },
    })
    expect(mockFetch).not.toHaveBeenCalled()

    mockFetch.mockResolvedValueOnce(sdkResponse())
    expect(await evaluationOnly.isEnabled('vip', { userId: 'user-123' })).toBe(true)
  })
})

describe('getAllFlags', () => {
  it('returns every unarchived flag of the project in the managed environment', async () => {
    mockFetch.mockResolvedValueOnce(
      json(200, {
        items: [
          apiFlag(
            {
              on: true,
              fallthrough: {
                rollout: {
                  variations: [
                    { variation: 0, weight: 10_000 },
                    { variation: 1, weight: 90_000 },
                  ],
                },
              },
            },
            { key: 'a' },
          ),
          apiFlag({}, { key: 'archived', archived: true }),
          apiFlag({}, { key: undefined }),
          apiFlag({ on: false }, { key: 'b', description: 'Bee' }),
        ],
        totalCount: 4,
      }),
    )
    await expect(provider.getAllFlags()).resolves.toEqual([
      {
        name: 'a',
        enabled: true,
        percentage: 10,
        createdAt: new Date(CREATED),
        updatedAt: new Date(MODIFIED),
      },
      {
        name: 'b',
        enabled: false,
        description: 'Bee',
        createdAt: new Date(CREATED),
        updatedAt: new Date(MODIFIED),
      },
    ])
    const url = new URL(requestAt(0).url)
    expect(url.origin + url.pathname).toBe(FLAGS_URL)
    expect(url.searchParams.get('env')).toBe('production')
  })

  it('reports a missing environment key under listFlags', async () => {
    const partial = createProvider({ apiKey: 'api-x', projectKey: 'p' })
    await expect(partial.getAllFlags()).rejects.toThrow('LAUNCHDARKLY_ENV_KEY is not set')
    expect(mockTrackBondFailure).toHaveBeenCalledWith({
      bond: 'feature-flags-launchdarkly',
      operation: 'listFlags',
      error: { name: 'LaunchDarklyConfigError' },
    })
  })
})

describe('setFlag', () => {
  const update: FeatureFlagUpdate = {
    name: 'new-dashboard',
    enabled: true,
    description: 'New dashboard',
    rules: [{ attribute: 'plan', operator: 'eq', value: 'pro' }],
    percentage: 25,
  }

  it('creates a missing flag as a boolean flag, then patches the environment', async () => {
    const created = apiFlag({}, { description: 'New dashboard' })
    const saved = apiFlag({ on: true, lastModified: SAVED }, { description: 'New dashboard' })
    mockFetch
      .mockResolvedValueOnce(notFound())
      .mockResolvedValueOnce(json(201, created))
      .mockResolvedValueOnce(json(200, created))
      .mockResolvedValueOnce(json(200, saved))

    await expect(provider.setFlag(update)).resolves.toEqual({
      name: 'new-dashboard',
      enabled: true,
      description: 'New dashboard',
      rules: [{ attribute: 'plan', operator: 'eq', value: 'pro' }],
      percentage: 25,
      createdAt: new Date(CREATED),
      updatedAt: new Date(SAVED),
    })

    expect(requestLines()).toEqual([
      `GET ${FLAGS_URL}/new-dashboard?env=production`,
      `POST ${FLAGS_URL}`,
      `GET ${FLAGS_URL}/new-dashboard?env=production`,
      `PATCH ${FLAGS_URL}/new-dashboard`,
    ])
    expect(requestAt(1).body).toEqual({
      key: 'new-dashboard',
      name: 'new-dashboard',
      description: 'New dashboard',
      variations: [{ value: true }, { value: false }],
      defaults: { onVariation: 0, offVariation: 1 },
    })
    expect(requestAt(3).headers.get('Content-Type')).toBe(
      'application/json; domain-model=launchdarkly.semanticpatch',
    )
    expect(requestAt(3).body).toEqual({
      environmentKey: 'production',
      instructions: [
        { kind: 'turnFlagOn' },
        {
          kind: 'replaceRules',
          rules: [
            {
              clauses: [
                {
                  contextKind: 'user',
                  attribute: 'plan',
                  op: 'in',
                  negate: false,
                  values: ['pro'],
                },
              ],
              rolloutContextKind: 'user',
              rolloutWeights: { vt: 25_000, vf: 75_000 },
            },
          ],
        },
        { kind: 'updateFallthroughVariationOrRollout', variationId: 'vf' },
      ],
    })
  })

  it('makes the next check poll again', async () => {
    mockFetch.mockResolvedValueOnce(sdkResponse())
    expect(await provider.isEnabled('kill-switch')).toBe(false)

    mockFetch
      .mockResolvedValueOnce(json(200, apiFlag({ on: false }, { key: 'kill-switch' })))
      .mockResolvedValueOnce(
        json(200, apiFlag({ on: true, lastModified: SAVED }, { key: 'kill-switch' })),
      )
    await provider.setFlag({ name: 'kill-switch', enabled: true })

    mockFetch.mockResolvedValueOnce(sdkResponse({ ...SDK_FLAGS, 'kill-switch': sdkFlag() }, '"v2"'))
    expect(await provider.isEnabled('kill-switch')).toBe(true)
    expect(requestAt(3).url).toBe(SDK_URL)
    expect(requestAt(3).headers.get('If-None-Match')).toBe('"v1"')
  })

  it('sends no patch when LaunchDarkly already holds the flag as asked', async () => {
    const current = apiFlag(
      {
        on: true,
        rules: [
          {
            clauses: [
              { contextKind: 'user', attribute: 'plan', op: 'in', values: ['pro'], negate: false },
            ],
            rollout: {
              contextKind: 'user',
              variations: [
                { variation: 0, weight: 25_000 },
                { variation: 1, weight: 75_000 },
              ],
            },
          },
        ],
        fallthrough: { variation: 1 },
      },
      { description: 'New dashboard' },
    )
    mockFetch.mockResolvedValueOnce(json(200, current))
    await expect(provider.setFlag(update)).resolves.toMatchObject({
      createdAt: new Date(CREATED),
      updatedAt: new Date(MODIFIED),
    })
    expect(requestLines()).toEqual([`GET ${FLAGS_URL}/new-dashboard?env=production`])
  })

  it('returns only the fields the update set', async () => {
    mockFetch.mockResolvedValueOnce(json(200, apiFlag({ on: true })))
    const result = await provider.setFlag({ name: 'new-dashboard', enabled: true })
    expect(result).toEqual({
      name: 'new-dashboard',
      enabled: true,
      createdAt: new Date(CREATED),
      updatedAt: new Date(MODIFIED),
    })
  })

  it('throws when the created flag cannot be read back', async () => {
    mockFetch
      .mockResolvedValueOnce(notFound())
      .mockResolvedValueOnce(json(201, {}))
      .mockResolvedValueOnce(notFound())
    await expect(provider.setFlag(update)).rejects.toThrow(
      'LaunchDarkly did not return flag "new-dashboard" after creating it',
    )
  })

  it('refuses an archived flag without changing it', async () => {
    mockFetch.mockResolvedValueOnce(json(200, apiFlag({}, { archived: true })))
    await expect(provider.setFlag(update)).rejects.toThrow(
      'LaunchDarkly flag "new-dashboard" is archived. Restore it in LaunchDarkly, or delete it, before setting it.',
    )
    expect(mockFetch).toHaveBeenCalledTimes(1)
  })

  it('refuses a multivariate flag without changing it', async () => {
    mockFetch.mockResolvedValueOnce(
      json(
        200,
        apiFlag(
          {},
          {
            variations: [
              { _id: 'a', value: 'blue' },
              { _id: 'b', value: 'green' },
            ],
          },
        ),
      ),
    )
    await expect(provider.setFlag(update)).rejects.toThrow(/setFlag manages boolean flags only/)
    expect(mockFetch).toHaveBeenCalledTimes(1)
  })

  it.each<
    [string, FeatureFlagUpdate, ErrorConstructor | RangeErrorConstructor | TypeErrorConstructor]
  >([
    [
      'an object rule value',
      { name: 'f', enabled: true, rules: [{ attribute: 'a', operator: 'eq', value: {} }] },
      TypeError,
    ],
    [
      'a null rule value',
      { name: 'f', enabled: true, rules: [{ attribute: 'a', operator: 'in', value: [null] }] },
      TypeError,
    ],
    ['a percentage above 100', { name: 'f', enabled: true, percentage: 101 }, RangeError],
    ['an empty name', { name: '', enabled: true }, TypeError],
    ['a dot-segment name', { name: '..', enabled: true }, TypeError],
  ])('rejects %s before any request', async (_label, invalid, errorType) => {
    await expect(provider.setFlag(invalid)).rejects.toBeInstanceOf(errorType)
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('names a missing environment key, reported under updateFlag', async () => {
    const partial = createProvider({ apiKey: 'api-x', projectKey: 'p' })
    await expect(partial.setFlag(update)).rejects.toThrow('LAUNCHDARKLY_ENV_KEY is not set')
    expect(mockTrackBondFailure).toHaveBeenCalledWith({
      bond: 'feature-flags-launchdarkly',
      operation: 'updateFlag',
      error: { name: 'LaunchDarklyConfigError' },
    })
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('throws when the flag has no configuration in the managed environment', async () => {
    mockFetch.mockResolvedValueOnce(json(200, apiFlag({}, { environments: {} })))
    await expect(provider.setFlag(update)).rejects.toThrow(/no "production" environment/)
  })

  it('surfaces a rejected patch as LaunchDarklyApiError and reports it', async () => {
    mockFetch
      .mockResolvedValueOnce(json(200, apiFlag()))
      .mockResolvedValueOnce(json(400, { code: 'invalid_request', message: 'invalid clause' }))
    const error = await rejection(provider.setFlag(update))
    expect(error).toBeInstanceOf(LaunchDarklyApiError)
    expect(error).toMatchObject({ status: 400, code: 'invalid_request' })
    expect(error).not.toHaveProperty('statusCode')
    expect(mockTrackBondFailure).toHaveBeenCalledWith({
      bond: 'feature-flags-launchdarkly',
      operation: 'updateFlag',
      error: { name: 'LaunchDarklyHttp400' },
      detail: 'invalid_request',
    })
  })
})

describe('deleteFlag', () => {
  it('deletes the flag and makes the next check poll again', async () => {
    mockFetch.mockResolvedValueOnce(sdkResponse())
    await provider.isEnabled('vip')

    mockFetch.mockResolvedValueOnce(new Response(null, { status: 204 }))
    await expect(provider.deleteFlag('vip')).resolves.toBeUndefined()
    expect(requestLines()[1]).toBe(`DELETE ${FLAGS_URL}/vip`)

    const { vip: _vip, ...rest } = SDK_FLAGS
    mockFetch.mockResolvedValueOnce(sdkResponse(rest, '"v2"'))
    expect(await provider.isEnabled('vip', { userId: 'user-123' })).toBe(false)
    expect(requestAt(2).url).toBe(SDK_URL)
  })

  it('throws a 404 LaunchDarklyApiError for an unknown flag', async () => {
    mockFetch.mockResolvedValueOnce(notFound())
    const error = await rejection(provider.deleteFlag('missing'))
    expect(error).toBeInstanceOf(LaunchDarklyApiError)
    expect(error).toMatchObject({ status: 404, code: 'not_found' })
  })

  it('throws for a name that cannot be a flag key, without a request', async () => {
    await expect(provider.deleteFlag('')).rejects.toThrow('Feature flag not found: ')
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('needs the management settings', async () => {
    await expect(createProvider({ sdkKey: 'sdk-only' }).deleteFlag('vip')).rejects.toMatchObject({
      errorKey: 'config.notConfigured',
    })
    expect(mockFetch).not.toHaveBeenCalled()
  })
})

describe('package entry point', () => {
  it('exports the provider, its factory, the error and the secret definitions — not the internals', async () => {
    const entry: Record<string, unknown> = await import('../index.js')
    expect(typeof entry.createProvider).toBe('function')
    expect(entry.LaunchDarklyApiError).toBe(LaunchDarklyApiError)
    expect(entry.LAUNCHDARKLY_DEFAULT_BASE_URL).toBe('https://sdk.launchdarkly.com')
    expect(entry.LAUNCHDARKLY_DEFAULT_API_BASE_URL).toBe('https://app.launchdarkly.com')
    expect(Array.isArray(entry.featureFlagsLaunchdarklySecretDefinitions)).toBe(true)
    expect(entry.provider).toBeDefined()
    for (const internal of [
      'evaluateFlag',
      'createFlagStore',
      'fetchSdkPayload',
      'buildInstructions',
    ]) {
      expect(entry).not.toHaveProperty(internal)
    }
  })

  it('registers the secret definitions on import; only the SDK key is required', async () => {
    await import('../provider.js')
    const { getSecretDefinition } = await import('@molecule/api-secrets')
    expect(getSecretDefinition('LAUNCHDARKLY_SDK_KEY')).toMatchObject({ required: true })
    for (const key of ENV_KEYS.slice(1)) {
      expect(getSecretDefinition(key)).toMatchObject({ required: false })
    }
  })

  it('creates the default provider lazily from the environment, and it works through the core API', async () => {
    vi.resetModules()
    const { provider: defaultProvider } = await import('../index.js')
    const core = await import('@molecule/api-feature-flags')
    vi.stubEnv('LAUNCHDARKLY_SDK_KEY', 'sdk-default-env')
    core.setProvider(defaultProvider)

    mockFetch.mockResolvedValueOnce(sdkResponse())
    expect(await core.isEnabled('vip', { userId: 'user-123' })).toBe(true)
    expect(await core.evaluateForUser('user-123', ['vip'])).toEqual({ vip: true })
    expect(requestAt(0).headers.get('Authorization')).toBe('sdk-default-env')
    expect(mockFetch).toHaveBeenCalledTimes(1)
  })
})
