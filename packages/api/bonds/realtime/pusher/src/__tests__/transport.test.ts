/**
 * Tests for the signed Pusher HTTP client.
 *
 * `fetch` is stubbed: these tests pin what goes on the wire (URL, cluster
 * host, signed query, body) and how failures surface (tagged config errors,
 * `PusherApiError`, failure telemetry). The signature is recomputed here from
 * the request as sent, independently of `signing.ts`.
 *
 * @module
 */

import { createHash, createHmac } from 'node:crypto'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { mockTrackBondFailure } = vi.hoisted(() => ({ mockTrackBondFailure: vi.fn() }))

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: mockTrackBondFailure,
}))

import { getSecretDefinition } from '@molecule/api-secrets'

import { PusherApiError } from '../errors.js'
import {
  getClient,
  PUSHER_DEFAULT_BASE_URL,
  PUSHER_DEFAULT_CLUSTER,
  resolveBaseUrl,
  resolveSigningCredentials,
} from '../transport.js'

const APP_ID = '123456'
const KEY = 'test-key'
const SECRET = 'test-secret'

const mockFetch = vi.fn<typeof fetch>()

/**
 * Builds a fresh fetch response (a body can be read only once).
 * @param body - The response text.
 * @param status - The HTTP status.
 * @returns The response.
 */
const respond = (body: string, status = 200): Response => new Response(body, { status })

/**
 * Returns the URL and init of one recorded fetch call.
 * @param index - Which call.
 * @returns The request URL and its init.
 */
const fetchCall = (index = 0): { url: URL; init: RequestInit } => {
  const call = mockFetch.mock.calls[index]
  if (!call) throw new Error(`fetch was not called ${String(index + 1)} time(s)`)
  return { url: new URL(String(call[0])), init: call[1] ?? {} }
}

/**
 * Recomputes the auth_signature Pusher would expect for a request as sent.
 * @param url - The request URL.
 * @param method - The HTTP method.
 * @param secret - The app secret.
 * @returns The hex signature.
 */
const expectedSignature = (url: URL, method: string, secret = SECRET): string => {
  const signed = [...url.searchParams]
    .filter(([name]) => name !== 'auth_signature')
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([name, value]) => `${name}=${value}`)
    .join('&')
  return createHmac('sha256', secret).update(`${method}\n${url.pathname}\n${signed}`).digest('hex')
}

beforeEach(() => {
  mockFetch.mockReset()
  mockTrackBondFailure.mockReset()
  vi.stubGlobal('fetch', mockFetch)
  vi.stubEnv('PUSHER_APP_ID', APP_ID)
  vi.stubEnv('PUSHER_KEY', KEY)
  vi.stubEnv('PUSHER_SECRET', SECRET)
  vi.stubEnv('PUSHER_CLUSTER', undefined)
  vi.stubEnv('PUSHER_BASE_URL', undefined)
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

describe('resolveBaseUrl', () => {
  it('defaults to the mt1 cluster host', () => {
    expect(PUSHER_DEFAULT_CLUSTER).toBe('mt1')
    expect(PUSHER_DEFAULT_BASE_URL).toBe('https://api-mt1.pusher.com')
    expect(resolveBaseUrl()).toBe('https://api-mt1.pusher.com')
  })

  it('routes PUSHER_CLUSTER to that cluster host', () => {
    vi.stubEnv('PUSHER_CLUSTER', ' eu ')
    expect(resolveBaseUrl()).toBe('https://api-eu.pusher.com')
    vi.stubEnv('PUSHER_CLUSTER', 'ap2')
    expect(resolveBaseUrl()).toBe('https://api-ap2.pusher.com')
  })

  it('falls back to mt1 for a blank cluster', () => {
    vi.stubEnv('PUSHER_CLUSTER', '   ')
    expect(resolveBaseUrl()).toBe('https://api-mt1.pusher.com')
  })

  it('refuses a cluster that would change the host', () => {
    for (const cluster of ['eu.evil.com/', 'eu@evil', 'eu evil', 'eu/x']) {
      vi.stubEnv('PUSHER_CLUSTER', cluster)
      expect(() => resolveBaseUrl()).toThrow(TypeError)
    }
  })

  it('lets PUSHER_BASE_URL replace the cluster URL, trimming trailing slashes', () => {
    vi.stubEnv('PUSHER_CLUSTER', 'eu')
    vi.stubEnv('PUSHER_BASE_URL', ' http://localhost:6001// ')
    expect(resolveBaseUrl()).toBe('http://localhost:6001')
  })
})

describe('resolveSigningCredentials', () => {
  it('returns the trimmed key and secret', () => {
    vi.stubEnv('PUSHER_KEY', ' k ')
    vi.stubEnv('PUSHER_SECRET', '\ts\n')
    expect(resolveSigningCredentials()).toEqual({ key: 'k', secret: 's' })
  })

  it('throws a tagged config-missing error naming a missing key', () => {
    vi.stubEnv('PUSHER_SECRET', undefined)
    let caught: unknown
    try {
      resolveSigningCredentials()
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(Error)
    expect(caught).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
    expect(String(caught)).toContain('PUSHER_SECRET is not set — realtime messaging is disabled.')
  })

  it('treats a whitespace-only value as missing', () => {
    vi.stubEnv('PUSHER_KEY', '   ')
    expect(() => resolveSigningCredentials()).toThrow('PUSHER_KEY is not set')
  })
})

describe('secret registration', () => {
  it('registers every PUSHER_* secret at import time', () => {
    expect(getSecretDefinition('PUSHER_APP_ID')?.required).toBe(true)
    expect(getSecretDefinition('PUSHER_KEY')?.required).toBe(true)
    expect(getSecretDefinition('PUSHER_SECRET')?.required).toBe(true)
    expect(getSecretDefinition('PUSHER_CLUSTER')).toMatchObject({ required: false, default: 'mt1' })
    expect(getSecretDefinition('PUSHER_BASE_URL')?.required).toBe(false)
  })
})

describe('getClient().request', () => {
  it('sends a signed POST with body_md5 to the default cluster', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date(1_700_000_000_500))
    mockFetch.mockResolvedValueOnce(respond('{}'))

    const result = await getClient().request({
      operation: 'broadcast',
      method: 'POST',
      path: '/events',
      body: { name: 'message', channels: ['private-room-lobby'], data: '{"a":1}' },
    })

    expect(result).toEqual({})
    expect(mockFetch).toHaveBeenCalledTimes(1)
    const { url, init } = fetchCall()
    const body = '{"name":"message","channels":["private-room-lobby"],"data":"{\\"a\\":1}"}'
    expect(url.origin).toBe('https://api-mt1.pusher.com')
    expect(url.pathname).toBe(`/apps/${APP_ID}/events`)
    expect(url.searchParams.get('auth_key')).toBe(KEY)
    expect(url.searchParams.get('auth_timestamp')).toBe('1700000000')
    expect(url.searchParams.get('auth_version')).toBe('1.0')
    expect(url.searchParams.get('body_md5')).toBe(createHash('md5').update(body).digest('hex'))
    expect(url.searchParams.get('auth_signature')).toBe(expectedSignature(url, 'POST'))
    expect(init.method).toBe('POST')
    expect(init.body).toBe(body)
    expect(init.headers).toEqual({ 'Content-Type': 'application/json' })
    expect(init.redirect).toBe('error')
    expect(init.signal).toBeInstanceOf(AbortSignal)
  })

  it("matches Pusher's documented signature end to end", async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date(1353088179 * 1000))
    vi.stubEnv('PUSHER_APP_ID', '3')
    vi.stubEnv('PUSHER_KEY', '278d425bdf160c739803')
    vi.stubEnv('PUSHER_SECRET', '7ad3773142a6692b25b8')
    mockFetch.mockResolvedValueOnce(respond('{}'))

    await getClient().request({
      operation: 'broadcast',
      method: 'POST',
      path: '/events',
      body: { name: 'foo', channels: ['project-3'], data: '{"some":"data"}' },
    })

    const { url } = fetchCall()
    expect(url.searchParams.get('body_md5')).toBe('ec365a775a4cd0599faeb73354201b6f')
    expect(url.searchParams.get('auth_signature')).toBe(
      'da454824c97ba181a32ccc17a72625ba02771f50b50e1e7430e47a1f3f457e6c',
    )
  })

  it('sends a GET with signed params and no body', async () => {
    mockFetch.mockResolvedValueOnce(respond('{"channels":{}}'))

    await getClient().request({
      operation: 'getRooms',
      method: 'GET',
      path: '/channels',
      params: { filter_by_prefix: 'private-room-' },
    })

    const { url, init } = fetchCall()
    expect(url.pathname).toBe(`/apps/${APP_ID}/channels`)
    expect(url.searchParams.get('filter_by_prefix')).toBe('private-room-')
    expect(url.searchParams.has('body_md5')).toBe(false)
    expect(url.searchParams.get('auth_signature')).toBe(expectedSignature(url, 'GET'))
    expect(init.method).toBe('GET')
    expect(init.body).toBeUndefined()
    expect(init.headers).toBeUndefined()
  })

  it('routes to PUSHER_CLUSTER and PUSHER_BASE_URL, read on each call', async () => {
    mockFetch.mockImplementation(async () => respond('{}'))
    const request = { operation: 'sendTo', method: 'POST' as const, path: '/events', body: {} }

    vi.stubEnv('PUSHER_CLUSTER', 'eu')
    await getClient().request(request)
    vi.stubEnv('PUSHER_BASE_URL', 'http://soketi.internal:6001/')
    await getClient().request(request)

    expect(fetchCall(0).url.origin).toBe('https://api-eu.pusher.com')
    expect(fetchCall(1).url.origin).toBe('http://soketi.internal:6001')
    expect(fetchCall(1).url.pathname).toBe(`/apps/${APP_ID}/events`)
  })

  it('uses credentials set after import', async () => {
    mockFetch.mockImplementation(async () => respond('{}'))
    vi.stubEnv('PUSHER_KEY', 'rotated-key')
    vi.stubEnv('PUSHER_SECRET', 'rotated-secret')

    await getClient().request({ operation: 'getRooms', method: 'GET', path: '/channels' })

    const { url } = fetchCall()
    expect(url.searchParams.get('auth_key')).toBe('rotated-key')
    expect(url.searchParams.get('auth_signature')).toBe(
      expectedSignature(url, 'GET', 'rotated-secret'),
    )
  })

  it('returns undefined for an empty or non-JSON 2xx body', async () => {
    mockFetch.mockResolvedValueOnce(respond('')).mockResolvedValueOnce(respond('ok'))
    const request = { operation: 'getRooms', method: 'GET' as const, path: '/channels' }

    await expect(getClient().request(request)).resolves.toBeUndefined()
    await expect(getClient().request(request)).resolves.toBeUndefined()
    expect(mockTrackBondFailure).not.toHaveBeenCalled()
  })

  it.each([['PUSHER_APP_ID'], ['PUSHER_KEY'], ['PUSHER_SECRET']])(
    'throws configNotConfiguredError without calling Pusher when %s is missing',
    async (key) => {
      vi.stubEnv(key, undefined)

      const error: unknown = await getClient()
        .request({ operation: 'broadcast', method: 'POST', path: '/events', body: {} })
        .catch((caught: unknown) => caught)

      expect(error).toBeInstanceOf(Error)
      expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
      expect(String(error)).toContain(`${key} is not set`)
      expect(mockFetch).not.toHaveBeenCalled()
      expect(mockTrackBondFailure).toHaveBeenCalledWith({
        bond: 'realtime-pusher',
        operation: 'broadcast',
        error: { name: 'PusherNotConfigured' },
      })
    },
  )

  it('refuses an app id that would need escaping in the signed path', async () => {
    vi.stubEnv('PUSHER_APP_ID', '12/../34')

    await expect(
      getClient().request({ operation: 'getRooms', method: 'GET', path: '/channels' }),
    ).rejects.toThrow(TypeError)
    expect(mockFetch).not.toHaveBeenCalled()
    expect(mockTrackBondFailure).toHaveBeenCalledWith({
      bond: 'realtime-pusher',
      operation: 'getRooms',
      error: { name: 'PusherError' },
    })
  })

  it('throws PusherApiError for a non-2xx answer and reports the failure', async () => {
    mockFetch.mockResolvedValueOnce(respond('Invalid signature: you should have sent ...', 401))

    const error: unknown = await getClient()
      .request({ operation: 'sendTo', method: 'POST', path: '/events', body: {} })
      .catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(PusherApiError)
    expect(error).toMatchObject({
      status: 401,
      code: undefined,
      body: 'Invalid signature: you should have sent ...',
      message: 'Pusher API error 401: Invalid signature: you should have sent ...',
    })
    expect(mockTrackBondFailure).toHaveBeenCalledTimes(1)
    expect(mockTrackBondFailure).toHaveBeenCalledWith({
      bond: 'realtime-pusher',
      operation: 'sendTo',
      error: { name: 'PusherHttp401' },
    })
  })

  it('reads a JSON error code from a Pusher-compatible server', async () => {
    mockFetch.mockResolvedValueOnce(respond('{"code":4009,"error":"over quota"}', 413))

    const error: unknown = await getClient()
      .request({ operation: 'broadcast', method: 'POST', path: '/events', body: {} })
      .catch((caught: unknown) => caught)

    expect(error).toMatchObject({ status: 413, code: '4009' })
    expect(mockTrackBondFailure).toHaveBeenCalledWith(
      expect.objectContaining({ error: { name: 'PusherHttp413' } }),
    )
  })

  it('rethrows a network failure and reports it without request content', async () => {
    const networkError = new TypeError('fetch failed')
    mockFetch.mockRejectedValueOnce(networkError)

    await expect(
      getClient().request({
        operation: 'disconnectUser',
        method: 'POST',
        path: '/users/u/terminate_connections',
        body: {},
      }),
    ).rejects.toBe(networkError)
    expect(mockTrackBondFailure).toHaveBeenCalledWith({
      bond: 'realtime-pusher',
      operation: 'disconnectUser',
      error: { name: 'PusherError' },
    })
  })
})
