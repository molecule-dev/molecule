/**
 * Tests for the OpenRouter HTTP transport: configuration resolution, the
 * attribution headers, error parsing and failure telemetry.
 *
 * @module
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

import { trackBondFailure } from '@molecule/api-analytics'

import { OPENROUTER_DEFAULT_BASE_URL } from '../constants.js'
import { OpenRouterApiError } from '../errors.js'
import {
  attributionHeaders,
  openrouterFetch,
  parseErrorBody,
  resolveApiKey,
  resolveBaseUrl,
} from '../transport.js'
import {
  capturedRequest,
  jsonResponse,
  mockFetch,
  setupEnvironment,
  TEST_API_KEY,
} from './helpers.js'

const mockTrack = vi.mocked(trackBondFailure)

let restore: () => void

beforeEach(() => {
  vi.resetAllMocks()
  restore = setupEnvironment()
})

afterEach(() => {
  restore()
})

describe('resolveBaseUrl', () => {
  it("defaults to OpenRouter's API", () => {
    expect(resolveBaseUrl()).toBe('https://openrouter.ai/api/v1')
    expect(OPENROUTER_DEFAULT_BASE_URL).toBe('https://openrouter.ai/api/v1')
  })

  it('honors OPENROUTER_BASE_URL, read on each call, without trailing slashes', () => {
    process.env.OPENROUTER_BASE_URL = 'https://gateway.example.com/api/v1//'
    expect(resolveBaseUrl()).toBe('https://gateway.example.com/api/v1')
  })

  it('prefers a configured override over the environment', () => {
    process.env.OPENROUTER_BASE_URL = 'https://env.example.com/api/v1'
    expect(resolveBaseUrl('https://config.example.com/v1/')).toBe('https://config.example.com/v1')
  })
})

describe('resolveApiKey', () => {
  it('reads OPENROUTER_API_KEY when called, not when imported', () => {
    process.env.OPENROUTER_API_KEY = 'sk-or-v1-late'
    expect(resolveApiKey(undefined, 'chat')).toBe('sk-or-v1-late')
  })

  it('prefers a configured key over the environment', () => {
    expect(resolveApiKey('sk-or-v1-config', 'chat')).toBe('sk-or-v1-config')
  })

  it('throws the tagged config-missing error naming the key, and records it', () => {
    delete process.env.OPENROUTER_API_KEY
    let thrown: unknown
    try {
      resolveApiKey(undefined, 'chat')
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeInstanceOf(Error)
    expect(thrown).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
    expect((thrown as Error).message).toMatch(/OPENROUTER_API_KEY is not set/)
    expect((thrown as Error).message).toContain('https://openrouter.ai/settings/keys')
    expect(mockTrack).toHaveBeenCalledWith({
      bond: 'ai-openrouter',
      operation: 'chat',
      error: { name: 'OpenRouterNotConfigured' },
    })
  })

  it('treats an empty key as missing', () => {
    process.env.OPENROUTER_API_KEY = ''
    expect(() => resolveApiKey('', 'chat')).toThrow(/OPENROUTER_API_KEY/)
  })
})

describe('attributionHeaders', () => {
  it('sends nothing when neither value is set', () => {
    expect(attributionHeaders()).toEqual({})
  })

  it('reads OPENROUTER_SITE_URL and OPENROUTER_APP_NAME as HTTP-Referer and X-Title', () => {
    process.env.OPENROUTER_SITE_URL = ' https://example.com '
    process.env.OPENROUTER_APP_NAME = 'My App'
    expect(attributionHeaders()).toEqual({
      'HTTP-Referer': 'https://example.com',
      'X-Title': 'My App',
    })
  })

  it('prefers configured values over the environment', () => {
    process.env.OPENROUTER_SITE_URL = 'https://env.example.com'
    process.env.OPENROUTER_APP_NAME = 'Env App'
    expect(
      attributionHeaders({ siteUrl: 'https://config.example.com', appName: 'Config App' }),
    ).toEqual({ 'HTTP-Referer': 'https://config.example.com', 'X-Title': 'Config App' })
  })

  it('keeps a Latin-1 app name', () => {
    const name = `Caf${String.fromCodePoint(0xe9)}`
    expect(attributionHeaders({ appName: name })).toEqual({ 'X-Title': name })
  })

  it('leaves out a value fetch cannot send as a header instead of failing the request', () => {
    const cjk = String.fromCodePoint(0x4e2d, 0x6587)
    expect(attributionHeaders({ appName: cjk, siteUrl: 'https://example.com' })).toEqual({
      'HTTP-Referer': 'https://example.com',
    })
    expect(attributionHeaders({ appName: 'Line\nbreak' })).toEqual({})
    // The check matches what fetch itself refuses.
    expect(() => new Headers({ 'X-Title': cjk })).toThrow()
  })
})

describe('parseErrorBody', () => {
  it("reads OpenRouter's error object, numeric code and metadata included", () => {
    const text = JSON.stringify({
      error: {
        code: 403,
        message: 'Input was flagged',
        metadata: { reasons: ['harassment'], provider_name: 'OpenAI' },
      },
    })
    expect(parseErrorBody(text)).toEqual({
      code: 403,
      message: 'Input was flagged',
      metadata: { reasons: ['harassment'], provider_name: 'OpenAI' },
    })
  })

  it('accepts a string code and a bare string error', () => {
    expect(parseErrorBody('{"error":{"code":"server_error","message":"x"}}')).toEqual({
      code: 'server_error',
      message: 'x',
    })
    expect(parseErrorBody('{"error":"gateway says no"}')).toEqual({ message: 'gateway says no' })
  })

  it('returns undefined for an empty, non-JSON or error-less body', () => {
    expect(parseErrorBody('')).toBeUndefined()
    expect(parseErrorBody('<html>Bad gateway</html>')).toBeUndefined()
    expect(parseErrorBody('{"message":"no error key"}')).toBeUndefined()
    expect(parseErrorBody('null')).toBeUndefined()
  })
})

describe('openrouterFetch', () => {
  it('sends an authenticated JSON POST that refuses redirects', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse(200, { ok: true }))
    const response = await openrouterFetch({
      operation: 'chat',
      method: 'POST',
      path: '/chat/completions',
      apiKey: TEST_API_KEY,
      body: { model: 'openai/gpt-4o-mini' },
      headers: { 'X-Title': 'My App' },
    })

    expect(response.status).toBe(200)
    const request = capturedRequest()
    expect(request.url).toBe('https://openrouter.ai/api/v1/chat/completions')
    expect(request.init.method).toBe('POST')
    expect(request.init.redirect).toBe('error')
    expect(request.headers).toEqual({
      Authorization: `Bearer ${TEST_API_KEY}`,
      'Content-Type': 'application/json',
      'X-Title': 'My App',
    })
    expect(request.body).toEqual({ model: 'openai/gpt-4o-mini' })
  })

  it('sends a GET with no body, no Content-Type and no Authorization when there is no key', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse(200, { data: [] }))
    await openrouterFetch({ operation: 'listModels', method: 'GET', path: '/models' })

    const request = capturedRequest()
    expect(request.init.method).toBe('GET')
    expect(request.init.body).toBeUndefined()
    expect(request.headers).toEqual({})
  })

  it('uses the base URL override', async () => {
    process.env.OPENROUTER_BASE_URL = 'https://gateway.example.com/api/v1/'
    mockFetch.mockResolvedValueOnce(jsonResponse(200, {}))
    await openrouterFetch({ operation: 'listModels', method: 'GET', path: '/models' })
    expect(capturedRequest().url).toBe('https://gateway.example.com/api/v1/models')
  })

  it('passes the caller signal, or else the deadline', async () => {
    const caller = new AbortController()
    const deadline = new AbortController()
    mockFetch.mockResolvedValue(jsonResponse(200, {}))

    await openrouterFetch({
      operation: 'chat',
      method: 'GET',
      path: '/x',
      signal: caller.signal,
      deadline: deadline.signal,
    })
    expect(capturedRequest(0).init.signal).toBe(caller.signal)

    await openrouterFetch({
      operation: 'chat',
      method: 'GET',
      path: '/x',
      deadline: deadline.signal,
    })
    expect(capturedRequest(1).init.signal).toBe(deadline.signal)
  })

  it('throws OpenRouterApiError for a non-2xx response and records it', async () => {
    mockFetch.mockResolvedValueOnce(
      jsonResponse(
        402,
        { error: { code: 402, message: 'Insufficient credits' } },
        { 'retry-after': '7' },
      ),
    )

    const error = await openrouterFetch({
      operation: 'chat',
      method: 'POST',
      path: '/chat/completions',
      apiKey: TEST_API_KEY,
      body: {},
    }).catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(OpenRouterApiError)
    expect(error).toMatchObject({
      name: 'OpenRouterApiError',
      status: 402,
      code: '402',
      body: { code: 402, message: 'Insufficient credits' },
      retryAfterSeconds: 7,
    })
    expect((error as Error).message).toBe('OpenRouter API error 402 (402): Insufficient credits')
    // Not tagged: the middleware must answer 500, not echo OpenRouter's status.
    expect(error).not.toHaveProperty('statusCode')
    expect(error).not.toHaveProperty('errorKey')
    expect(mockTrack).toHaveBeenCalledWith({
      bond: 'ai-openrouter',
      operation: 'chat',
      error: { name: 'OpenRouterHttp402' },
      detail: '402',
    })
  })

  it('keeps a non-JSON error body in the message', async () => {
    mockFetch.mockResolvedValueOnce(new Response('upstream exploded', { status: 500 }))
    const error = await openrouterFetch({ operation: 'chat', method: 'GET', path: '/x' }).catch(
      (caught: unknown) => caught,
    )
    expect(error).toBeInstanceOf(OpenRouterApiError)
    expect((error as OpenRouterApiError).body).toBeUndefined()
    expect((error as Error).message).toBe('OpenRouter API error 500: upstream exploded')
    expect(mockTrack).toHaveBeenCalledWith({
      bond: 'ai-openrouter',
      operation: 'chat',
      error: { name: 'OpenRouterHttp500' },
    })
  })

  it('rethrows a network failure and records it', async () => {
    const failure = new TypeError('fetch failed')
    mockFetch.mockRejectedValueOnce(failure)
    await expect(
      openrouterFetch({ operation: 'listModels', method: 'GET', path: '/models' }),
    ).rejects.toBe(failure)
    expect(mockTrack).toHaveBeenCalledWith({
      bond: 'ai-openrouter',
      operation: 'listModels',
      error: { name: 'OpenRouterNetworkError' },
    })
  })

  it("records the bond's own deadline as a timeout", async () => {
    const deadline = new AbortController()
    deadline.abort()
    mockFetch.mockRejectedValueOnce(new DOMException('timed out', 'TimeoutError'))
    await expect(
      openrouterFetch({ operation: 'chat', method: 'GET', path: '/x', deadline: deadline.signal }),
    ).rejects.toThrow('timed out')
    expect(mockTrack).toHaveBeenCalledWith({
      bond: 'ai-openrouter',
      operation: 'chat',
      error: { name: 'OpenRouterTimeout' },
    })
  })

  it("never records the caller's own abort", async () => {
    const caller = new AbortController()
    caller.abort()
    mockFetch.mockRejectedValueOnce(new DOMException('aborted', 'AbortError'))
    await expect(
      openrouterFetch({ operation: 'chat', method: 'GET', path: '/x', signal: caller.signal }),
    ).rejects.toThrow('aborted')
    expect(mockTrack).not.toHaveBeenCalled()
  })
})
