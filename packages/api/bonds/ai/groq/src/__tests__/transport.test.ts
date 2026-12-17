/**
 * Tests for the Groq HTTP transport: the bond's vendor boundary.
 *
 * @module
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { trackBondFailure } from '@molecule/api-analytics'

import { GROQ_DEFAULT_BASE_URL } from '../constants.js'
import { GroqApiError } from '../errors.js'
import type { GroqRequest } from '../transport.js'
import {
  groqFetch,
  parseErrorBody,
  resolveApiKey,
  resolveBaseUrl,
  trackGroqFailure,
} from '../transport.js'
import { jsonResponse, mockFetch, sentRequest, setupEnvironment, TEST_API_KEY } from './helpers.js'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

/** A request the tests send unless they override a field. */
const request: GroqRequest = {
  operation: 'listModels',
  capability: 'Groq model listing',
  method: 'GET',
  path: '/models',
}

/**
 * The rejection of a promise that must reject.
 *
 * @param promise - The promise under test.
 * @returns What it rejected with.
 */
async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise
  } catch (error) {
    return error
  }
  throw new Error('expected the promise to reject')
}

let restoreEnvironment: () => void

beforeEach(() => {
  vi.resetAllMocks()
  restoreEnvironment = setupEnvironment()
})

afterEach(() => {
  restoreEnvironment()
})

describe('resolveBaseUrl', () => {
  it("defaults to Groq's OpenAI-compatible endpoint", () => {
    expect(GROQ_DEFAULT_BASE_URL).toBe('https://api.groq.com/openai/v1')
    expect(resolveBaseUrl()).toBe('https://api.groq.com/openai/v1')
  })

  it('honors GROQ_BASE_URL, read on each call, and trims trailing slashes', () => {
    process.env.GROQ_BASE_URL = 'https://gateway.example.com/openai/v1//'
    expect(resolveBaseUrl()).toBe('https://gateway.example.com/openai/v1')
    process.env.GROQ_BASE_URL = 'https://other.example.com/v1'
    expect(resolveBaseUrl()).toBe('https://other.example.com/v1')
  })

  it('prefers an explicit override over the environment', () => {
    process.env.GROQ_BASE_URL = 'https://env.example.com/v1'
    expect(resolveBaseUrl('https://config.example.com/v1/')).toBe('https://config.example.com/v1')
  })

  it('treats an empty GROQ_BASE_URL as unset', () => {
    process.env.GROQ_BASE_URL = ''
    expect(resolveBaseUrl()).toBe(GROQ_DEFAULT_BASE_URL)
  })
})

describe('resolveApiKey', () => {
  it('reads GROQ_API_KEY on each call', () => {
    expect(resolveApiKey(request)).toBe(TEST_API_KEY)
    process.env.GROQ_API_KEY = 'gsk_rotated'
    expect(resolveApiKey(request)).toBe('gsk_rotated')
  })

  it('prefers an explicit key over the environment', () => {
    expect(resolveApiKey({ ...request, apiKey: 'gsk_config' })).toBe('gsk_config')
  })

  it('throws the tagged config-missing error and records the failure when no key is set', () => {
    delete process.env.GROQ_API_KEY

    let thrown: unknown
    try {
      resolveApiKey(request)
    } catch (error) {
      thrown = error
    }

    expect(thrown).toBeInstanceOf(Error)
    expect(thrown).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
    const { message } = thrown as Error
    expect(message).toContain('GROQ_API_KEY is not set')
    expect(message).toContain('Groq model listing is disabled')
    expect(message).toContain('https://console.groq.com/keys')
    expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
      bond: 'ai-groq',
      operation: 'listModels',
      error: { name: 'GroqNotConfigured' },
    })
  })

  it('treats an empty GROQ_API_KEY as missing', () => {
    process.env.GROQ_API_KEY = ''
    expect(() => resolveApiKey(request)).toThrow(/GROQ_API_KEY is not set/)
  })
})

describe('parseErrorBody', () => {
  it("reads Groq's error object", () => {
    const text = JSON.stringify({
      error: {
        message: 'Rate limit reached',
        type: 'tokens',
        code: 'rate_limit_exceeded',
        failed_generation: '<tool>',
        param: 'ignored',
      },
    })
    expect(parseErrorBody(text)).toEqual({
      message: 'Rate limit reached',
      type: 'tokens',
      code: 'rate_limit_exceeded',
      failed_generation: '<tool>',
    })
  })

  it('keeps only string fields', () => {
    expect(
      parseErrorBody(JSON.stringify({ error: { message: 42, type: null, code: 'x' } })),
    ).toEqual({ code: 'x' })
  })

  it('reads a gateway-style string error', () => {
    expect(parseErrorBody(JSON.stringify({ error: 'upstream unavailable' }))).toEqual({
      message: 'upstream unavailable',
    })
  })

  it.each([
    ['an empty body', ''],
    ['a body that is not JSON', '<html>502 Bad Gateway</html>'],
    ['JSON without an error', '{"ok":false}'],
    ['a JSON primitive', '"nope"'],
    ['a null error', '{"error":null}'],
  ])('returns undefined for %s', (_label, text) => {
    expect(parseErrorBody(text)).toBeUndefined()
  })
})

describe('trackGroqFailure', () => {
  it('reports a class-stable name and leaves the detail out when there is none', () => {
    trackGroqFailure('chat', 'GroqNetworkError')
    expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
      bond: 'ai-groq',
      operation: 'chat',
      error: { name: 'GroqNetworkError' },
    })
  })

  it("passes Groq's error code as the detail", () => {
    trackGroqFailure('chat', 'GroqHttp429', 'rate_limit_exceeded')
    expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
      bond: 'ai-groq',
      operation: 'chat',
      error: { name: 'GroqHttp429' },
      detail: 'rate_limit_exceeded',
    })
  })
})

describe('groqFetch', () => {
  it('sends a GET with Bearer auth to the base URL plus the path', async () => {
    mockFetch.mockResolvedValue(jsonResponse(200, { data: [] }))

    const response = await groqFetch(request)

    expect(response.status).toBe(200)
    expect(mockFetch).toHaveBeenCalledTimes(1)
    const sent = sentRequest()
    expect(sent.url).toBe('https://api.groq.com/openai/v1/models')
    expect(sent.init.method).toBe('GET')
    expect(sent.init.redirect).toBe('error')
    expect(sent.init.body).toBeUndefined()
    expect(sent.headers.get('authorization')).toBe(`Bearer ${TEST_API_KEY}`)
    expect(sent.headers.has('content-type')).toBe(false)
    expect(trackBondFailure).not.toHaveBeenCalled()
  })

  it('sends a JSON body with its content type and any extra headers', async () => {
    mockFetch.mockResolvedValue(jsonResponse(200, {}))

    await groqFetch({
      ...request,
      method: 'POST',
      path: '/chat/completions',
      body: { model: 'm', messages: [] },
      headers: { 'X-Mol-Request-Id': 'req-1' },
    })

    const sent = sentRequest()
    expect(sent.url).toBe('https://api.groq.com/openai/v1/chat/completions')
    expect(sent.init.method).toBe('POST')
    expect(sent.headers.get('content-type')).toBe('application/json')
    expect(sent.headers.get('x-mol-request-id')).toBe('req-1')
    expect(sent.body).toEqual({ model: 'm', messages: [] })
  })

  it('uses the key and base URL overrides instead of the environment', async () => {
    process.env.GROQ_BASE_URL = 'https://env.example.com/v1'
    mockFetch.mockResolvedValue(jsonResponse(200, {}))

    await groqFetch({ ...request, apiKey: 'gsk_config', baseUrl: 'https://config.example.com/v1/' })

    const sent = sentRequest()
    expect(sent.url).toBe('https://config.example.com/v1/models')
    expect(sent.headers.get('authorization')).toBe('Bearer gsk_config')
  })

  it('reads GROQ_API_KEY and GROQ_BASE_URL at call time, not import time', async () => {
    mockFetch.mockImplementation(async () => jsonResponse(200, {}))

    await groqFetch(request)
    process.env.GROQ_API_KEY = 'gsk_late'
    process.env.GROQ_BASE_URL = 'https://late.example.com/openai/v1'
    await groqFetch(request)

    expect(sentRequest(0).url).toBe('https://api.groq.com/openai/v1/models')
    expect(sentRequest(1).url).toBe('https://late.example.com/openai/v1/models')
    expect(sentRequest(1).headers.get('authorization')).toBe('Bearer gsk_late')
  })

  it('rejects with the config-missing error before any request when the key is not set', async () => {
    delete process.env.GROQ_API_KEY

    const error = await rejectionOf(groqFetch(request))

    expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
    expect(mockFetch).not.toHaveBeenCalled()
    expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
      bond: 'ai-groq',
      operation: 'listModels',
      error: { name: 'GroqNotConfigured' },
    })
  })

  it('throws GroqApiError with status, code and body for a 4xx, and records it', async () => {
    mockFetch.mockResolvedValue(
      jsonResponse(401, {
        error: {
          message: 'Invalid API Key',
          type: 'invalid_request_error',
          code: 'invalid_api_key',
        },
      }),
    )

    const error = await rejectionOf(groqFetch(request))

    expect(error).toBeInstanceOf(GroqApiError)
    expect(error).toBeInstanceOf(Error)
    const apiError = error as GroqApiError
    expect(apiError.name).toBe('GroqApiError')
    expect(apiError.status).toBe(401)
    expect(apiError.code).toBe('invalid_api_key')
    expect(apiError.body).toEqual({
      message: 'Invalid API Key',
      type: 'invalid_request_error',
      code: 'invalid_api_key',
    })
    expect(apiError.retryAfterSeconds).toBeUndefined()
    expect(apiError.message).toBe('Groq API error 401 (invalid_api_key): Invalid API Key')
    // Not tagged: the API middleware must answer its generic 500, not Groq's status.
    expect(apiError).not.toHaveProperty('statusCode')
    expect(apiError).not.toHaveProperty('errorKey')
    expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
      bond: 'ai-groq',
      operation: 'listModels',
      error: { name: 'GroqHttp401' },
      detail: 'invalid_api_key',
    })
  })

  it('falls back to the error type as the code, and reads retry-after on a 429', async () => {
    mockFetch.mockResolvedValue(
      jsonResponse(
        429,
        { error: { message: 'Rate limit reached for model', type: 'tokens' } },
        { 'retry-after': '7' },
      ),
    )

    const error = (await rejectionOf(groqFetch(request))) as GroqApiError

    expect(error).toBeInstanceOf(GroqApiError)
    expect(error.status).toBe(429)
    expect(error.code).toBe('tokens')
    expect(error.retryAfterSeconds).toBe(7)
    expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
      bond: 'ai-groq',
      operation: 'listModels',
      error: { name: 'GroqHttp429' },
      detail: 'tokens',
    })
  })

  it('throws GroqApiError for a 5xx whose body is not JSON, quoting a bounded slice of it', async () => {
    const page = `<html>${'x'.repeat(2000)}</html>`
    mockFetch.mockResolvedValue(new Response(page, { status: 502 }))

    const error = (await rejectionOf(groqFetch(request))) as GroqApiError

    expect(error).toBeInstanceOf(GroqApiError)
    expect(error.status).toBe(502)
    expect(error.code).toBeUndefined()
    expect(error.body).toBeUndefined()
    expect(error.message.startsWith('Groq API error 502: <html>xxx')).toBe(true)
    expect(error.message.length).toBeLessThan(600)
    expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
      bond: 'ai-groq',
      operation: 'listModels',
      error: { name: 'GroqHttp502' },
    })
  })

  it('says so when a rejected response has no body at all', async () => {
    mockFetch.mockResolvedValue(new Response(null, { status: 503 }))

    const error = (await rejectionOf(groqFetch(request))) as GroqApiError

    expect(error.message).toBe('Groq API error 503: no response body')
  })

  it('still throws GroqApiError when the error body cannot be read', async () => {
    const response = new Response(null, { status: 500 })
    vi.spyOn(response, 'text').mockRejectedValue(new TypeError('terminated'))
    mockFetch.mockResolvedValue(response)

    const error = (await rejectionOf(groqFetch(request))) as GroqApiError

    expect(error).toBeInstanceOf(GroqApiError)
    expect(error.status).toBe(500)
    expect(error.body).toBeUndefined()
    expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
      bond: 'ai-groq',
      operation: 'listModels',
      error: { name: 'GroqHttp500' },
    })
  })

  it('records a network failure and rethrows the original error', async () => {
    const failure = new TypeError('fetch failed')
    mockFetch.mockRejectedValue(failure)

    const error = await rejectionOf(groqFetch(request))

    expect(error).toBe(failure)
    expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
      bond: 'ai-groq',
      operation: 'listModels',
      error: { name: 'GroqNetworkError' },
    })
  })

  it("records the bond's own deadline as a timeout", async () => {
    const deadline = AbortSignal.abort(new DOMException('timed out', 'TimeoutError'))
    mockFetch.mockImplementation(async (_input, init) => {
      throw init?.signal?.reason
    })

    const error = await rejectionOf(groqFetch({ ...request, deadline }))

    expect(error).toBe(deadline.reason)
    expect(sentRequest().init.signal).toBe(deadline)
    expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
      bond: 'ai-groq',
      operation: 'listModels',
      error: { name: 'GroqTimeout' },
    })
  })

  it("rethrows the caller's own abort without recording a failure", async () => {
    const controller = new AbortController()
    const deadline = AbortSignal.timeout(60_000)
    controller.abort(new Error('user navigated away'))
    mockFetch.mockImplementation(async (_input, init) => {
      throw init?.signal?.reason
    })

    const error = await rejectionOf(groqFetch({ ...request, signal: controller.signal, deadline }))

    expect(error).toBe(controller.signal.reason)
    // The caller's signal owns the request when there is one.
    expect(sentRequest().init.signal).toBe(controller.signal)
    expect(trackBondFailure).not.toHaveBeenCalled()
  })

  it("rethrows the caller's abort when it lands while an error body is being read", async () => {
    const controller = new AbortController()
    const response = new Response(null, { status: 500 })
    vi.spyOn(response, 'text').mockImplementation(async () => {
      controller.abort(new Error('cancelled'))
      throw controller.signal.reason
    })
    mockFetch.mockResolvedValue(response)

    const error = await rejectionOf(groqFetch({ ...request, signal: controller.signal }))

    expect(error).toBe(controller.signal.reason)
    expect(trackBondFailure).not.toHaveBeenCalled()
  })
})
