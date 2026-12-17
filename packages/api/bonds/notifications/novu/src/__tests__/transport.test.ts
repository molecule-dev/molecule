/**
 * Tests for the low-level Novu request helpers (the escape hatch for Novu
 * endpoints the provider does not wrap).
 *
 * @module
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { trackBondFailure } from '@molecule/api-analytics'

import {
  NOVU_DEFAULT_TIMEOUT_MS,
  NovuApiError,
  novuRequest,
  novuRequestOrNull,
  resolveNovuBaseUrl,
  trackNovuFailure,
} from '../index.js'
import { jsonResponse, mockFetch, requestAt } from './helpers.js'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

const originalEnv = process.env

beforeEach(() => {
  vi.resetAllMocks()
  vi.stubGlobal('fetch', mockFetch)
  process.env = { ...originalEnv, NOVU_API_KEY: 'test-novu-key' }
  delete process.env.NOVU_BASE_URL
})

afterEach(() => {
  vi.unstubAllGlobals()
  process.env = originalEnv
})

describe('novuRequest', () => {
  it('calls any v1 endpoint with the resolved key, base URL and query', async () => {
    mockFetch.mockResolvedValue(jsonResponse(200, { data: [{ key: 'on-call' }] }))

    const response = await novuRequest({
      operation: 'listTopics',
      method: 'GET',
      path: '/topics',
      query: { page: 0, pageSize: 10, key: undefined },
    })

    expect(response).toEqual({ status: 200, body: { data: [{ key: 'on-call' }] } })
    const request = requestAt()
    expect(request.url).toBe('https://api.novu.co/v1/topics?page=0&pageSize=10')
    expect(request.headers.get('authorization')).toBe('ApiKey test-novu-key')
  })

  it('resolves an empty or non-JSON 2xx body as undefined', async () => {
    mockFetch.mockResolvedValue(new Response(null, { status: 204 }))

    await expect(
      novuRequest({ operation: 'removeTopic', method: 'DELETE', path: '/topics/on-call' }),
    ).resolves.toEqual({ status: 204, body: undefined })
  })

  it('reports failures under the given operation', async () => {
    mockFetch.mockResolvedValue(jsonResponse(403, { statusCode: 403, message: 'Forbidden' }))

    await expect(
      novuRequest({ operation: 'createTopic', method: 'POST', path: '/topics', body: {} }),
    ).rejects.toBeInstanceOf(NovuApiError)
    expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
      bond: 'notifications-novu',
      operation: 'createTopic',
      error: { name: 'NovuHttp403' },
    })
  })

  it('throws on 404', async () => {
    mockFetch.mockResolvedValue(jsonResponse(404, { statusCode: 404, message: 'Not found' }))

    await expect(
      novuRequest({ operation: 'getTopic', method: 'GET', path: '/topics/x' }),
    ).rejects.toMatchObject({ status: 404 })
  })
})

describe('novuRequestOrNull', () => {
  it('resolves null on 404 without reporting', async () => {
    mockFetch.mockResolvedValue(jsonResponse(404, { statusCode: 404, message: 'Not found' }))

    await expect(
      novuRequestOrNull({ operation: 'getTopic', method: 'GET', path: '/topics/x' }),
    ).resolves.toBeNull()
    expect(trackBondFailure).not.toHaveBeenCalled()
  })

  it('resolves 2xx responses and throws other errors', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse(200, { data: { key: 'x' } }))
    mockFetch.mockResolvedValueOnce(jsonResponse(500, { statusCode: 500, message: 'Internal' }))

    await expect(
      novuRequestOrNull({ operation: 'getTopic', method: 'GET', path: '/topics/x' }),
    ).resolves.toEqual({ status: 200, body: { data: { key: 'x' } } })
    await expect(
      novuRequestOrNull({ operation: 'getTopic', method: 'GET', path: '/topics/x' }),
    ).rejects.toBeInstanceOf(NovuApiError)
    expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
      bond: 'notifications-novu',
      operation: 'getTopic',
      error: { name: 'NovuHttp500' },
    })
  })

  it('throws the config-missing error without a key', async () => {
    delete process.env.NOVU_API_KEY

    await expect(
      novuRequestOrNull({ operation: 'getTopic', method: 'GET', path: '/topics/x' }),
    ).rejects.toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
    expect(mockFetch).not.toHaveBeenCalled()
  })
})

describe('resolveNovuBaseUrl', () => {
  it.each([
    [undefined, undefined, 'https://api.novu.co'],
    [undefined, 'https://eu.api.novu.co', 'https://eu.api.novu.co'],
    [undefined, 'https://eu.api.novu.co/v1', 'https://eu.api.novu.co'],
    [undefined, 'https://eu.api.novu.co/v1///', 'https://eu.api.novu.co'],
    ['http://localhost:3000/', 'https://eu.api.novu.co', 'http://localhost:3000'],
    ['', 'https://eu.api.novu.co', 'https://eu.api.novu.co'],
  ])('config %j + env %j → %s', (baseUrl, env, expected) => {
    if (env === undefined) delete process.env.NOVU_BASE_URL
    else process.env.NOVU_BASE_URL = env

    expect(resolveNovuBaseUrl(baseUrl === undefined ? undefined : { baseUrl })).toBe(expected)
  })
})

describe('trackNovuFailure', () => {
  it('reports the class only, with an optional name override', () => {
    trackNovuFailure('send', new TypeError('bad input'), 'NovuInvalidNotification')
    trackNovuFailure('send', 'thrown string')

    expect(trackBondFailure).toHaveBeenNthCalledWith(1, {
      bond: 'notifications-novu',
      operation: 'send',
      error: { name: 'NovuInvalidNotification' },
    })
    expect(trackBondFailure).toHaveBeenNthCalledWith(2, {
      bond: 'notifications-novu',
      operation: 'send',
      error: { name: 'NovuNetworkError' },
    })
  })

  it('exports the default timeout', () => {
    expect(NOVU_DEFAULT_TIMEOUT_MS).toBe(10_000)
  })
})
