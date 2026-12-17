/**
 * Tests for the LaunchDarkly HTTP client: settings resolution, the SDK
 * polling endpoint, the REST API v2 flag routes, and failure reporting.
 *
 * @module
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { mockTrackBondFailure } = vi.hoisted(() => ({ mockTrackBondFailure: vi.fn() }))

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: mockTrackBondFailure,
}))

import { LaunchDarklyApiError } from '../errors.js'
import {
  type ApiSettings,
  createApiFlag,
  deleteApiFlag,
  fetchSdkPayload,
  getApiFlag,
  listApiFlags,
  patchApiFlag,
  resolveApiSettings,
  resolveSdkSettings,
  type SdkSettings,
} from '../transport.js'

const mockFetch = vi.fn<(input: string | URL | Request, init?: RequestInit) => Promise<Response>>()

const ENV_KEYS = [
  'LAUNCHDARKLY_SDK_KEY',
  'LAUNCHDARKLY_API_KEY',
  'LAUNCHDARKLY_PROJECT_KEY',
  'LAUNCHDARKLY_ENV_KEY',
  'LAUNCHDARKLY_BASE_URL',
  'LAUNCHDARKLY_API_BASE_URL',
]

const SDK_KEY = 'sdk-secret-0000'
const API_KEY = 'api-secret-1111'

const SDK: SdkSettings = {
  sdkKey: SDK_KEY,
  baseUrl: 'https://sdk.launchdarkly.com',
  timeoutMs: 5000,
}
const API: ApiSettings = {
  apiKey: API_KEY,
  projectKey: 'default',
  environmentKey: 'production',
  baseUrl: 'https://app.launchdarkly.com',
  timeoutMs: 5000,
}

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

/**
 * Builds a plain-text (or empty) response.
 * @param status - HTTP status.
 * @param body - Raw body, or null for none.
 * @param headers - Extra headers.
 * @returns The response.
 */
const text = (
  status: number,
  body: string | null,
  headers: Record<string, string> = {},
): Response => new Response(body, { status, headers })

/**
 * Reads one request the bond made.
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
    body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined,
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
 * Asserts a value is a `LaunchDarklyApiError` and returns it typed.
 * @param error - The value.
 * @returns The error.
 */
const apiError = (error: unknown): LaunchDarklyApiError => {
  expect(error).toBeInstanceOf(LaunchDarklyApiError)
  if (!(error instanceof LaunchDarklyApiError)) throw new Error('not a LaunchDarklyApiError')
  return error
}

beforeEach(() => {
  vi.stubGlobal('fetch', mockFetch)
  for (const key of ENV_KEYS) vi.stubEnv(key, '')
})

afterEach(() => {
  vi.resetAllMocks()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

describe('LaunchDarklyApiError', () => {
  it('carries the status, code and body, and prefers the body message', () => {
    const error = new LaunchDarklyApiError(
      404,
      { code: 'not_found', message: 'Unknown resource', id: 'abc' },
      '{"code":"not_found"}',
    )
    expect(error).toBeInstanceOf(Error)
    expect(error.name).toBe('LaunchDarklyApiError')
    expect(error.status).toBe(404)
    expect(error.code).toBe('not_found')
    expect(error.body).toEqual({ code: 'not_found', message: 'Unknown resource', id: 'abc' })
    expect(error.message).toBe('LaunchDarkly API error 404 (not_found): Unknown resource')
    expect(error).not.toHaveProperty('statusCode')
    expect(error).not.toHaveProperty('errorKey')
  })

  it('quotes at most 300 characters of a raw body, or says there was none', () => {
    const long = `  ${'x'.repeat(400)}  `
    expect(new LaunchDarklyApiError(502, undefined, long).message).toBe(
      `LaunchDarkly API error 502: ${'x'.repeat(300)}`,
    )
    expect(new LaunchDarklyApiError(500, undefined, '   ').message).toBe(
      'LaunchDarkly API error 500: no response body',
    )
    expect(new LaunchDarklyApiError(500, {}, 'raw').message).toBe('LaunchDarkly API error 500: raw')
  })
})

describe('resolveSdkSettings', () => {
  it('reads the SDK key and base URL from the environment at call time', () => {
    vi.stubEnv('LAUNCHDARKLY_SDK_KEY', 'sdk-from-env')
    expect(resolveSdkSettings(undefined)).toEqual({
      sdkKey: 'sdk-from-env',
      baseUrl: 'https://sdk.launchdarkly.com',
      timeoutMs: 5000,
    })
    vi.stubEnv('LAUNCHDARKLY_SDK_KEY', 'sdk-rotated')
    vi.stubEnv('LAUNCHDARKLY_BASE_URL', 'https://relay.internal:8030///')
    expect(resolveSdkSettings({})).toMatchObject({
      sdkKey: 'sdk-rotated',
      baseUrl: 'https://relay.internal:8030',
    })
  })

  it('prefers config values over the environment', () => {
    vi.stubEnv('LAUNCHDARKLY_SDK_KEY', 'sdk-from-env')
    vi.stubEnv('LAUNCHDARKLY_BASE_URL', 'https://env.example')
    expect(
      resolveSdkSettings({
        sdkKey: 'sdk-config',
        baseUrl: 'https://sdk.eu.launchdarkly.com/',
        requestTimeoutMs: 1234,
      }),
    ).toEqual({ sdkKey: 'sdk-config', baseUrl: 'https://sdk.eu.launchdarkly.com', timeoutMs: 1234 })
  })

  it.each([0, -5, Number.NaN, Infinity])(
    'falls back to the 5 s timeout for requestTimeoutMs %s',
    (requestTimeoutMs) => {
      expect(resolveSdkSettings({ sdkKey: 'sdk-x', requestTimeoutMs }).timeoutMs).toBe(5000)
    },
  )

  it('throws a tagged config-missing error, and reports it, when the SDK key is not set', () => {
    let thrown: unknown
    try {
      resolveSdkSettings({ apiKey: 'api-x' })
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeInstanceOf(Error)
    expect(thrown).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
    expect(String((thrown as Error).message)).toContain(
      'LAUNCHDARKLY_SDK_KEY is not set — feature flag evaluation is disabled.',
    )
    expect(String((thrown as Error).message)).toContain(
      'https://launchdarkly.com/docs/home/account/environment/keys',
    )
    expect(mockTrackBondFailure).toHaveBeenCalledWith({
      bond: 'feature-flags-launchdarkly',
      operation: 'poll',
      error: { name: 'LaunchDarklyConfigError' },
    })
  })
})

describe('resolveApiSettings', () => {
  it('reads every setting from the environment, with the default API origin', () => {
    vi.stubEnv('LAUNCHDARKLY_API_KEY', 'api-env')
    vi.stubEnv('LAUNCHDARKLY_PROJECT_KEY', 'proj')
    vi.stubEnv('LAUNCHDARKLY_ENV_KEY', 'staging')
    expect(resolveApiSettings(undefined, 'getFlag')).toEqual({
      apiKey: 'api-env',
      projectKey: 'proj',
      environmentKey: 'staging',
      baseUrl: 'https://app.launchdarkly.com',
      timeoutMs: 5000,
    })
    vi.stubEnv('LAUNCHDARKLY_API_BASE_URL', 'https://app.launchdarkly.us/')
    expect(resolveApiSettings(undefined, 'getFlag').baseUrl).toBe('https://app.launchdarkly.us')
  })

  it('prefers config values over the environment', () => {
    vi.stubEnv('LAUNCHDARKLY_API_KEY', 'api-env')
    expect(
      resolveApiSettings(
        {
          apiKey: 'api-config',
          projectKey: 'p',
          environmentKey: 'e',
          apiBaseUrl: 'https://app.eu.launchdarkly.com',
          requestTimeoutMs: 250,
        },
        'listFlags',
      ),
    ).toEqual({
      apiKey: 'api-config',
      projectKey: 'p',
      environmentKey: 'e',
      baseUrl: 'https://app.eu.launchdarkly.com',
      timeoutMs: 250,
    })
  })

  it.each([
    [{}, 'LAUNCHDARKLY_API_KEY'],
    [{ apiKey: 'api-x' }, 'LAUNCHDARKLY_PROJECT_KEY'],
    [{ apiKey: 'api-x', projectKey: 'p' }, 'LAUNCHDARKLY_ENV_KEY'],
  ])('names the first missing management setting (%o → %s)', (config, missing) => {
    let thrown: unknown
    try {
      resolveApiSettings(config, 'deleteFlag')
    } catch (error) {
      thrown = error
    }
    expect(thrown).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
    expect((thrown as Error).message).toContain(
      `${missing} is not set — feature flag management is disabled.`,
    )
    expect(mockTrackBondFailure).toHaveBeenCalledWith({
      bond: 'feature-flags-launchdarkly',
      operation: 'deleteFlag',
      error: { name: 'LaunchDarklyConfigError' },
    })
  })

  it('does not need the SDK key', () => {
    expect(() =>
      resolveApiSettings({ apiKey: 'a', projectKey: 'p', environmentKey: 'e' }, 'getFlag'),
    ).not.toThrow()
  })
})

describe('fetchSdkPayload', () => {
  it('polls /sdk/latest-all with the bare SDK key and returns the flags, segments and entity tag', async () => {
    const flags = { f: { key: 'f', on: true } }
    const segments = { s: { key: 's', included: ['u'] } }
    mockFetch.mockResolvedValueOnce(json(200, { flags, segments }, { ETag: '"v1"' }))

    await expect(fetchSdkPayload(SDK)).resolves.toEqual({
      payload: { flags, segments },
      etag: '"v1"',
    })

    const request = requestAt(0)
    expect(request.url).toBe('https://sdk.launchdarkly.com/sdk/latest-all')
    expect(request.init.method).toBe('GET')
    expect(request.headers.get('Authorization')).toBe(SDK_KEY)
    expect(request.headers.get('Accept')).toBe('application/json')
    expect(request.headers.has('If-None-Match')).toBe(false)
    expect(request.init.redirect).toBe('error')
    expect(request.init.signal).toBeInstanceOf(AbortSignal)
    expect(request.init.body).toBeUndefined()
  })

  it('defaults missing segments to none and tolerates a missing entity tag', async () => {
    mockFetch.mockResolvedValueOnce(json(200, { flags: {}, segments: [] }))
    await expect(fetchSdkPayload(SDK)).resolves.toEqual({
      payload: { flags: {}, segments: {} },
      etag: undefined,
    })
  })

  it('revalidates with If-None-Match and keeps the held payload on 304', async () => {
    const held = { payload: { flags: { f: { on: true } }, segments: {} }, etag: '"v1"' }
    mockFetch.mockResolvedValueOnce(text(304, null))
    const result = await fetchSdkPayload(SDK, held)
    expect(result.payload).toBe(held.payload)
    expect(result.etag).toBe('"v1"')
    expect(requestAt(0).headers.get('If-None-Match')).toBe('"v1"')

    mockFetch.mockResolvedValueOnce(text(304, null, { ETag: '"v1-gzip"' }))
    await expect(fetchSdkPayload(SDK, held)).resolves.toMatchObject({ etag: '"v1-gzip"' })
  })

  it('replaces the held payload when LaunchDarkly answers 200 to a conditional request', async () => {
    const held = { payload: { flags: {}, segments: {} }, etag: '"v1"' }
    const flags = { g: { on: false } }
    mockFetch.mockResolvedValueOnce(json(200, { flags, segments: {} }, { ETag: '"v2"' }))
    await expect(fetchSdkPayload(SDK, held)).resolves.toEqual({
      payload: { flags, segments: {} },
      etag: '"v2"',
    })
  })

  it('does not send If-None-Match for a held payload without an entity tag, and rejects a 304', async () => {
    const held = { payload: { flags: {}, segments: {} }, etag: undefined }
    mockFetch.mockResolvedValueOnce(text(304, null))
    const error = apiError(await rejection(fetchSdkPayload(SDK, held)))
    expect(requestAt(0).headers.has('If-None-Match')).toBe(false)
    expect(error.status).toBe(304)
  })

  it.each<[string, Response]>([
    ['a non-JSON body', text(200, '<html>maintenance</html>')],
    ['an empty body', text(200, '')],
    ['a body without flags', json(200, { segments: {} })],
    ['flags that are an array', json(200, { flags: [] })],
    ['a JSON array', json(200, [])],
  ])('rejects %s with an invalid_response error', async (_label, response) => {
    mockFetch.mockResolvedValueOnce(response)
    const error = apiError(await rejection(fetchSdkPayload(SDK)))
    expect(error.status).toBe(200)
    expect(error.code).toBe('invalid_response')
    expect(error.message).toContain('The response body is not the expected JSON object')
    expect(mockTrackBondFailure).toHaveBeenCalledWith({
      bond: 'feature-flags-launchdarkly',
      operation: 'poll',
      error: { name: 'LaunchDarklyHttp200' },
      detail: 'invalid_response',
    })
  })

  it('turns a LaunchDarkly error body into LaunchDarklyApiError and reports it without the key', async () => {
    mockFetch.mockResolvedValueOnce(
      json(401, { code: 'unauthorized', message: 'Invalid account ID header', id: 'err-1' }),
    )
    const error = apiError(await rejection(fetchSdkPayload(SDK)))
    expect(error.status).toBe(401)
    expect(error.code).toBe('unauthorized')
    expect(error.body).toEqual({
      code: 'unauthorized',
      message: 'Invalid account ID header',
      id: 'err-1',
    })
    expect(error.message).toBe(
      'LaunchDarkly API error 401 (unauthorized): Invalid account ID header',
    )
    expect(mockTrackBondFailure).toHaveBeenCalledTimes(1)
    expect(mockTrackBondFailure).toHaveBeenCalledWith({
      bond: 'feature-flags-launchdarkly',
      operation: 'poll',
      error: { name: 'LaunchDarklyHttp401' },
      detail: 'unauthorized',
    })
    expect(JSON.stringify(mockTrackBondFailure.mock.calls)).not.toContain(SDK_KEY)
    expect(error.message).not.toContain(SDK_KEY)
  })

  it('ignores non-string fields of an error body', async () => {
    mockFetch.mockResolvedValueOnce(json(500, { code: 42, message: ['x'], id: null }))
    const error = apiError(await rejection(fetchSdkPayload(SDK)))
    expect(error.body).toEqual({ code: undefined, message: undefined, id: undefined })
    expect(error.code).toBe(undefined)
    expect(mockTrackBondFailure).toHaveBeenCalledWith({
      bond: 'feature-flags-launchdarkly',
      operation: 'poll',
      error: { name: 'LaunchDarklyHttp500' },
    })
  })

  it('quotes a non-JSON 5xx body in the error', async () => {
    mockFetch.mockResolvedValueOnce(text(503, '<html>Service Unavailable</html>'))
    const error = apiError(await rejection(fetchSdkPayload(SDK)))
    expect(error.status).toBe(503)
    expect(error.code).toBe(undefined)
    expect(error.body).toBe(undefined)
    expect(error.message).toBe('LaunchDarkly API error 503: <html>Service Unavailable</html>')
  })

  it('rethrows a network failure unchanged and reports it', async () => {
    const failure = new TypeError('fetch failed')
    mockFetch.mockRejectedValueOnce(failure)
    expect(await rejection(fetchSdkPayload(SDK))).toBe(failure)
    expect(mockTrackBondFailure).toHaveBeenCalledWith({
      bond: 'feature-flags-launchdarkly',
      operation: 'poll',
      error: { name: 'LaunchDarklyNetworkError' },
    })
  })

  it('aborts a request that takes longer than the timeout and reports a timeout', async () => {
    mockFetch.mockImplementationOnce(
      (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason))
        }),
    )
    const error = await rejection(fetchSdkPayload({ ...SDK, timeoutMs: 20 }))
    expect(error).toMatchObject({ name: 'TimeoutError' })
    expect(mockTrackBondFailure).toHaveBeenCalledWith({
      bond: 'feature-flags-launchdarkly',
      operation: 'poll',
      error: { name: 'LaunchDarklyTimeout' },
    })
  })
})

describe('getApiFlag', () => {
  it('gets one flag in the managed environment with the bare token and pinned API version', async () => {
    mockFetch.mockResolvedValueOnce(json(200, { key: 'flag key', environments: {} }))
    await expect(getApiFlag({ ...API, projectKey: 'my/proj' }, 'flag key')).resolves.toEqual({
      key: 'flag key',
      environments: {},
    })
    const request = requestAt(0)
    expect(request.url).toBe(
      'https://app.launchdarkly.com/api/v2/flags/my%2Fproj/flag%20key?env=production',
    )
    expect(request.init.method).toBe('GET')
    expect(request.headers.get('Authorization')).toBe(API_KEY)
    expect(request.headers.get('LD-API-Version')).toBe('20240415')
    expect(request.headers.get('Accept')).toBe('application/json')
    expect(request.headers.has('Content-Type')).toBe(false)
    expect(request.init.body).toBeUndefined()
    expect(request.init.redirect).toBe('error')
  })

  it('returns null on 404', async () => {
    mockFetch.mockResolvedValueOnce(json(404, { code: 'not_found', message: 'Unknown resource' }))
    await expect(getApiFlag(API, 'missing')).resolves.toBe(null)
    expect(mockTrackBondFailure).not.toHaveBeenCalled()
  })

  it('throws on any other error status, and on a 2xx that is not an object', async () => {
    mockFetch.mockResolvedValueOnce(
      json(403, { code: 'forbidden', message: 'Access to the requested resource was denied' }),
    )
    const forbidden = apiError(await rejection(getApiFlag(API, 'f')))
    expect(forbidden.status).toBe(403)
    expect(mockTrackBondFailure).toHaveBeenCalledWith({
      bond: 'feature-flags-launchdarkly',
      operation: 'getFlag',
      error: { name: 'LaunchDarklyHttp403' },
      detail: 'forbidden',
    })

    mockFetch.mockResolvedValueOnce(json(200, ['not', 'a', 'flag']))
    expect(apiError(await rejection(getApiFlag(API, 'f'))).code).toBe('invalid_response')
  })
})

describe('listApiFlags', () => {
  it('asks for full environment configuration, sorted by key', async () => {
    mockFetch.mockResolvedValueOnce(json(200, { items: [{ key: 'a' }], totalCount: 1 }))
    await expect(listApiFlags(API)).resolves.toEqual([{ key: 'a' }])
    const url = new URL(requestAt(0).url)
    expect(url.origin + url.pathname).toBe('https://app.launchdarkly.com/api/v2/flags/default')
    expect(Object.fromEntries(url.searchParams)).toEqual({
      env: 'production',
      summary: '0',
      sort: 'key',
      limit: '100',
      offset: '0',
    })
    expect(requestAt(0).headers.get('LD-API-Version')).toBe('20240415')
  })

  it('reads every page until totalCount is reached', async () => {
    const page = (from: number, count: number): Array<{ key: string }> =>
      Array.from({ length: count }, (_, i) => ({ key: `flag-${from + i}` }))
    mockFetch
      .mockResolvedValueOnce(json(200, { items: page(0, 100), totalCount: 150 }))
      .mockResolvedValueOnce(json(200, { items: page(100, 50), totalCount: 150 }))
    const flags = await listApiFlags(API)
    expect(flags).toHaveLength(150)
    expect(flags[149]).toEqual({ key: 'flag-149' })
    expect(mockFetch).toHaveBeenCalledTimes(2)
    expect(new URL(requestAt(1).url).searchParams.get('offset')).toBe('100')
  })

  it('stops at an empty page when there is no totalCount, and skips items that are not objects', async () => {
    mockFetch
      .mockResolvedValueOnce(json(200, { items: [{ key: 'a' }, null, 'b', [1], { key: 'c' }] }))
      .mockResolvedValueOnce(json(200, { items: [] }))
    await expect(listApiFlags(API)).resolves.toEqual([{ key: 'a' }, { key: 'c' }])
    expect(new URL(requestAt(1).url).searchParams.get('offset')).toBe('5')
  })

  it('treats a page without items as the end', async () => {
    mockFetch.mockResolvedValueOnce(json(200, { totalCount: 3 }))
    await expect(listApiFlags(API)).resolves.toEqual([])
    expect(mockFetch).toHaveBeenCalledTimes(1)
  })

  it('throws, and reports, a rate-limited page', async () => {
    mockFetch
      .mockResolvedValueOnce(json(200, { items: [{ key: 'a' }], totalCount: 2 }))
      .mockResolvedValueOnce(
        json(429, { code: 'rate_limited', message: 'You have made too many requests' }),
      )
    const error = apiError(await rejection(listApiFlags(API)))
    expect(error.status).toBe(429)
    expect(error.code).toBe('rate_limited')
    expect(mockTrackBondFailure).toHaveBeenCalledWith({
      bond: 'feature-flags-launchdarkly',
      operation: 'listFlags',
      error: { name: 'LaunchDarklyHttp429' },
      detail: 'rate_limited',
    })
  })

  it('gives up on a listing that never ends', async () => {
    mockFetch.mockImplementation(async () => json(200, { items: [{ key: 'same' }] }))
    await expect(listApiFlags(API)).rejects.toThrow(
      "LaunchDarkly's flag list did not end after 1000 pages of 100 flags",
    )
    expect(mockFetch).toHaveBeenCalledTimes(1000)
  })
})

describe('createApiFlag', () => {
  it('posts the flag as JSON', async () => {
    mockFetch.mockResolvedValueOnce(json(201, { key: 'f' }))
    await expect(createApiFlag(API, { key: 'f', name: 'f' })).resolves.toBeUndefined()
    const request = requestAt(0)
    expect(request.url).toBe('https://app.launchdarkly.com/api/v2/flags/default')
    expect(request.init.method).toBe('POST')
    expect(request.headers.get('Content-Type')).toBe('application/json')
    expect(request.body).toEqual({ key: 'f', name: 'f' })
  })

  it('throws, and reports, a conflict', async () => {
    mockFetch.mockResolvedValueOnce(json(409, { code: 'conflict', message: 'Key already exists' }))
    const error = apiError(await rejection(createApiFlag(API, { key: 'f' })))
    expect(error.status).toBe(409)
    expect(mockTrackBondFailure).toHaveBeenCalledWith({
      bond: 'feature-flags-launchdarkly',
      operation: 'createFlag',
      error: { name: 'LaunchDarklyHttp409' },
      detail: 'conflict',
    })
  })
})

describe('patchApiFlag', () => {
  it('sends a semantic patch for the managed environment and returns the patched flag', async () => {
    mockFetch.mockResolvedValueOnce(
      json(200, { key: 'f', environments: { production: { on: true } } }),
    )
    const instructions = [{ kind: 'turnFlagOn' }]
    await expect(patchApiFlag(API, 'f', instructions)).resolves.toEqual({
      key: 'f',
      environments: { production: { on: true } },
    })
    const request = requestAt(0)
    expect(request.url).toBe('https://app.launchdarkly.com/api/v2/flags/default/f')
    expect(request.init.method).toBe('PATCH')
    expect(request.headers.get('Content-Type')).toBe(
      'application/json; domain-model=launchdarkly.semanticpatch',
    )
    expect(request.body).toEqual({ environmentKey: 'production', instructions })
  })

  it('throws, and reports, a rejected patch and a 2xx that is not an object', async () => {
    mockFetch.mockResolvedValueOnce(
      json(400, { code: 'invalid_request', message: 'unknown instruction' }),
    )
    const error = apiError(await rejection(patchApiFlag(API, 'f', [{ kind: 'nope' }])))
    expect(error.code).toBe('invalid_request')
    expect(mockTrackBondFailure).toHaveBeenCalledWith({
      bond: 'feature-flags-launchdarkly',
      operation: 'updateFlag',
      error: { name: 'LaunchDarklyHttp400' },
      detail: 'invalid_request',
    })

    mockFetch.mockResolvedValueOnce(text(200, ''))
    expect(apiError(await rejection(patchApiFlag(API, 'f', [{ kind: 'turnFlagOn' }]))).code).toBe(
      'invalid_response',
    )
  })
})

describe('deleteApiFlag', () => {
  it('deletes the flag and accepts an empty 204', async () => {
    mockFetch.mockResolvedValueOnce(text(204, null))
    await expect(deleteApiFlag(API, 'old/flag')).resolves.toBeUndefined()
    const request = requestAt(0)
    expect(request.url).toBe('https://app.launchdarkly.com/api/v2/flags/default/old%2Fflag')
    expect(request.init.method).toBe('DELETE')
    expect(request.headers.has('Content-Type')).toBe(false)
  })

  it('throws, and reports, an unknown flag', async () => {
    mockFetch.mockResolvedValueOnce(json(404, { code: 'not_found', message: 'Unknown resource' }))
    const error = apiError(await rejection(deleteApiFlag(API, 'missing')))
    expect(error.status).toBe(404)
    expect(error.code).toBe('not_found')
    expect(mockTrackBondFailure).toHaveBeenCalledWith({
      bond: 'feature-flags-launchdarkly',
      operation: 'deleteFlag',
      error: { name: 'LaunchDarklyHttp404' },
      detail: 'not_found',
    })
  })
})
