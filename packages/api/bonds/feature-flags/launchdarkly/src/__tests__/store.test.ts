/**
 * Tests for the in-memory flag store: polling, TTL caching, `ETag`
 * revalidation, shared concurrent refreshes, invalidation, and answering
 * from the last fetched flags when a refresh fails.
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

import { LaunchDarklyApiError } from '../errors.js'
import { createFlagStore } from '../store.js'

const mockFetch = vi.fn<(input: string | URL | Request, init?: RequestInit) => Promise<Response>>()

const T0 = Date.parse('2026-12-17T12:00:00Z')

/**
 * An SDK payload whose only flag is `marker`, so payloads are told apart.
 * @param marker - The flag key.
 * @param etag - The response's entity tag.
 * @returns The 200 response.
 */
const payloadResponse = (marker: string, etag?: string): Response =>
  new Response(JSON.stringify({ flags: { [marker]: { key: marker, on: true } }, segments: {} }), {
    status: 200,
    headers: { 'Content-Type': 'application/json', ...(etag ? { ETag: etag } : {}) },
  })

/**
 * A 304 Not Modified response.
 * @returns The response.
 */
const notModified = (): Response => new Response(null, { status: 304 })

/**
 * The flag keys of a payload.
 * @param payload - The payload.
 * @param payload.flags - Its flags.
 * @returns The keys.
 */
const keysOf = (payload: { flags: Record<string, unknown> }): string[] => Object.keys(payload.flags)

/**
 * The request headers of one fetch call.
 * @param index - Which call.
 * @returns The headers.
 */
const headersAt = (index: number): Headers => new Headers(mockFetch.mock.calls[index]?.[1]?.headers)

/**
 * A response that resolves when the test says so.
 * @returns The promise to hand fetch, and its resolver.
 */
const deferred = (): { promise: Promise<Response>; resolve: (response: Response) => void } => {
  let resolve: (response: Response) => void = () => undefined
  const promise = new Promise<Response>((settle) => {
    resolve = settle
  })
  return { promise, resolve }
}

/**
 * Moves the fake clock forward.
 * @param ms - Milliseconds.
 */
const advance = (ms: number): void => {
  vi.setSystemTime(Date.now() + ms)
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(T0)
  vi.stubGlobal('fetch', mockFetch)
  vi.stubEnv('LAUNCHDARKLY_SDK_KEY', 'sdk-env-key')
  vi.stubEnv('LAUNCHDARKLY_BASE_URL', '')
})

afterEach(() => {
  vi.useRealTimers()
  vi.resetAllMocks()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

describe('createFlagStore', () => {
  it('fetches nothing until the first load', () => {
    createFlagStore()
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('evaluates from memory within the TTL, then revalidates with If-None-Match', async () => {
    const store = createFlagStore()
    mockFetch.mockResolvedValueOnce(payloadResponse('first', '"e1"'))

    expect(keysOf(await store.load())).toEqual(['first'])
    advance(29_999)
    expect(keysOf(await store.load())).toEqual(['first'])
    expect(mockFetch).toHaveBeenCalledTimes(1)
    expect(headersAt(0).has('If-None-Match')).toBe(false)

    advance(1)
    mockFetch.mockResolvedValueOnce(notModified())
    expect(keysOf(await store.load())).toEqual(['first'])
    expect(mockFetch).toHaveBeenCalledTimes(2)
    expect(headersAt(1).get('If-None-Match')).toBe('"e1"')

    // A 304 restarts the TTL.
    advance(29_999)
    await store.load()
    expect(mockFetch).toHaveBeenCalledTimes(2)

    advance(1)
    mockFetch.mockResolvedValueOnce(payloadResponse('second', '"e2"'))
    expect(keysOf(await store.load())).toEqual(['second'])
    expect(headersAt(2).get('If-None-Match')).toBe('"e1"')

    advance(30_000)
    mockFetch.mockResolvedValueOnce(notModified())
    expect(keysOf(await store.load())).toEqual(['second'])
    expect(headersAt(3).get('If-None-Match')).toBe('"e2"')
  })

  it('reads the SDK key and base URL on each load', async () => {
    const store = createFlagStore()
    mockFetch.mockResolvedValueOnce(payloadResponse('a', '"ea"'))
    await store.load()
    expect(headersAt(0).get('Authorization')).toBe('sdk-env-key')
    expect(String(mockFetch.mock.calls[0]?.[0])).toBe('https://sdk.launchdarkly.com/sdk/latest-all')
  })

  it('polls afresh, unconditionally, when the SDK key or base URL changes', async () => {
    const store = createFlagStore()
    mockFetch.mockResolvedValueOnce(payloadResponse('old-env', '"e1"'))
    await store.load()

    vi.stubEnv('LAUNCHDARKLY_SDK_KEY', 'sdk-other-env')
    mockFetch.mockResolvedValueOnce(payloadResponse('new-env', '"e1"'))
    expect(keysOf(await store.load())).toEqual(['new-env'])
    expect(headersAt(1).get('Authorization')).toBe('sdk-other-env')
    expect(headersAt(1).has('If-None-Match')).toBe(false)

    vi.stubEnv('LAUNCHDARKLY_BASE_URL', 'https://relay.internal')
    mockFetch.mockResolvedValueOnce(payloadResponse('relay', '"r1"'))
    expect(keysOf(await store.load())).toEqual(['relay'])
    expect(String(mockFetch.mock.calls[2]?.[0])).toBe('https://relay.internal/sdk/latest-all')
    expect(headersAt(2).has('If-None-Match')).toBe(false)
  })

  it('prefers the config SDK key over the environment', async () => {
    const store = createFlagStore({ sdkKey: 'sdk-config' })
    mockFetch.mockResolvedValueOnce(payloadResponse('a'))
    await store.load()
    expect(headersAt(0).get('Authorization')).toBe('sdk-config')
  })

  it('throws the config-missing error, without a request, when there is no SDK key', async () => {
    vi.stubEnv('LAUNCHDARKLY_SDK_KEY', '')
    const store = createFlagStore()
    await expect(store.load()).rejects.toMatchObject({
      statusCode: 503,
      errorKey: 'config.notConfigured',
    })
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('shares one request between concurrent loads', async () => {
    const store = createFlagStore()
    const response = deferred()
    mockFetch.mockReturnValueOnce(response.promise)

    const loads = [store.load(), store.load(), store.load()]
    response.resolve(payloadResponse('shared', '"e1"'))
    const payloads = await Promise.all(loads)

    expect(mockFetch).toHaveBeenCalledTimes(1)
    expect(payloads[0]).toBe(payloads[1])
    expect(payloads[1]).toBe(payloads[2])
    expect(keysOf(payloads[0])).toEqual(['shared'])
  })

  it('polls again after invalidate(), even within the TTL', async () => {
    const store = createFlagStore()
    mockFetch.mockResolvedValueOnce(payloadResponse('before', '"e1"'))
    await store.load()

    store.invalidate()
    mockFetch.mockResolvedValueOnce(payloadResponse('after', '"e2"'))
    expect(keysOf(await store.load())).toEqual(['after'])
    expect(headersAt(1).get('If-None-Match')).toBe('"e1"')

    // The invalidation is used up: the next load is served from memory.
    await store.load()
    expect(mockFetch).toHaveBeenCalledTimes(2)
  })

  it('never lets a refresh that an invalidation superseded overwrite a newer one', async () => {
    const store = createFlagStore()
    const stale = deferred()
    const fresh = deferred()
    mockFetch.mockReturnValueOnce(stale.promise).mockReturnValueOnce(fresh.promise)

    const staleLoad = store.load()
    store.invalidate()
    const freshLoad = store.load()
    expect(mockFetch).toHaveBeenCalledTimes(2)

    fresh.resolve(payloadResponse('fresh', '"e2"'))
    expect(keysOf(await freshLoad)).toEqual(['fresh'])
    stale.resolve(payloadResponse('stale', '"e1"'))
    expect(keysOf(await staleLoad)).toEqual(['stale'])

    expect(keysOf(await store.load())).toEqual(['fresh'])
    expect(mockFetch).toHaveBeenCalledTimes(2)
  })

  it('does not keep a superseded refresh that finishes first', async () => {
    const store = createFlagStore()
    const stale = deferred()
    const fresh = deferred()
    mockFetch.mockReturnValueOnce(stale.promise).mockReturnValueOnce(fresh.promise)

    const staleLoad = store.load()
    store.invalidate()
    stale.resolve(payloadResponse('stale', '"e1"'))
    await staleLoad

    const freshLoad = store.load()
    fresh.resolve(payloadResponse('fresh', '"e2"'))
    expect(keysOf(await freshLoad)).toEqual(['fresh'])
    expect(mockFetch).toHaveBeenCalledTimes(2)
  })

  it('keeps answering from the last fetched flags when a refresh fails, and retries one TTL later', async () => {
    const store = createFlagStore()
    mockFetch.mockResolvedValueOnce(payloadResponse('kept', '"e1"'))
    await store.load()

    advance(30_000)
    mockFetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ code: 'internal', message: 'boom' }), { status: 500 }),
    )
    expect(keysOf(await store.load())).toEqual(['kept'])
    expect(mockLogger.warn).toHaveBeenCalledTimes(1)
    expect(mockLogger.warn).toHaveBeenCalledWith(
      'LaunchDarkly flag refresh failed; evaluating the last fetched flags:',
      expect.any(LaunchDarklyApiError),
    )
    expect(mockTrackBondFailure).toHaveBeenCalledWith({
      bond: 'feature-flags-launchdarkly',
      operation: 'poll',
      error: { name: 'LaunchDarklyHttp500' },
      detail: 'internal',
    })

    // The failed attempt is stamped, so retries are one TTL apart.
    advance(10_000)
    await store.load()
    expect(mockFetch).toHaveBeenCalledTimes(2)

    advance(20_000)
    mockFetch.mockRejectedValueOnce(new TypeError('fetch failed'))
    expect(keysOf(await store.load())).toEqual(['kept'])
    expect(headersAt(2).get('If-None-Match')).toBe('"e1"')

    advance(30_000)
    mockFetch.mockResolvedValueOnce(payloadResponse('recovered', '"e2"'))
    expect(keysOf(await store.load())).toEqual(['recovered'])
  })

  it('throws when the first load fails, and tries again on the next load', async () => {
    const store = createFlagStore()
    mockFetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ code: 'unauthorized', message: 'Invalid SDK key' }), {
        status: 401,
      }),
    )
    await expect(store.load()).rejects.toBeInstanceOf(LaunchDarklyApiError)
    expect(mockLogger.warn).not.toHaveBeenCalled()

    mockFetch.mockResolvedValueOnce(payloadResponse('ok'))
    expect(keysOf(await store.load())).toEqual(['ok'])
    expect(mockFetch).toHaveBeenCalledTimes(2)
  })

  it('rejects every concurrent load that shares a failed first request', async () => {
    const store = createFlagStore()
    mockFetch.mockRejectedValueOnce(new TypeError('fetch failed'))
    const results = await Promise.allSettled([store.load(), store.load()])
    expect(results.map((result) => result.status)).toEqual(['rejected', 'rejected'])
    expect(mockFetch).toHaveBeenCalledTimes(1)
  })

  it('honors cacheTtlMs, including 0', async () => {
    const short = createFlagStore({ cacheTtlMs: 1000 })
    mockFetch.mockResolvedValueOnce(payloadResponse('a', '"e1"'))
    await short.load()
    advance(999)
    await short.load()
    expect(mockFetch).toHaveBeenCalledTimes(1)
    advance(1)
    mockFetch.mockResolvedValueOnce(notModified())
    await short.load()
    expect(mockFetch).toHaveBeenCalledTimes(2)

    mockFetch.mockReset()
    const none = createFlagStore({ cacheTtlMs: 0 })
    mockFetch
      .mockResolvedValueOnce(payloadResponse('a', '"e1"'))
      .mockResolvedValueOnce(notModified())
    await none.load()
    await none.load()
    expect(mockFetch).toHaveBeenCalledTimes(2)
  })

  it.each([-1, Number.NaN, Infinity])(
    'falls back to the 30 s TTL for cacheTtlMs %s',
    async (cacheTtlMs) => {
      const store = createFlagStore({ cacheTtlMs })
      mockFetch.mockResolvedValueOnce(payloadResponse('a', '"e1"'))
      await store.load()
      advance(29_999)
      await store.load()
      expect(mockFetch).toHaveBeenCalledTimes(1)
      advance(1)
      mockFetch.mockResolvedValueOnce(notModified())
      await store.load()
      expect(mockFetch).toHaveBeenCalledTimes(2)
    },
  )
})
