/**
 * Tests for Groq model listing.
 *
 * @module
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { trackBondFailure } from '@molecule/api-analytics'

import { GroqApiError } from '../errors.js'
import { listModels } from '../models.js'
import { jsonResponse, mockFetch, sentRequest, setupEnvironment, TEST_API_KEY } from './helpers.js'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

/** Groq's `GET /models` answer, trimmed to two entries. */
const modelList = {
  object: 'list',
  data: [
    {
      id: 'openai/gpt-oss-120b',
      object: 'model',
      created: 1754408224,
      owned_by: 'OpenAI',
      active: true,
      context_window: 131072,
      public_apps: null,
      max_completion_tokens: 65536,
    },
    {
      id: 'whisper-large-v3',
      object: 'model',
      created: 1693721698,
      owned_by: 'OpenAI',
      active: true,
      context_window: 448,
      public_apps: null,
    },
  ],
}

let restoreEnvironment: () => void

beforeEach(() => {
  vi.resetAllMocks()
  restoreEnvironment = setupEnvironment()
})

afterEach(() => {
  restoreEnvironment()
})

describe('listModels', () => {
  it('GETs /models with Bearer auth and returns the models in camelCase', async () => {
    mockFetch.mockResolvedValue(jsonResponse(200, modelList))

    const models = await listModels()

    expect(mockFetch).toHaveBeenCalledTimes(1)
    const sent = sentRequest()
    expect(sent.url).toBe('https://api.groq.com/openai/v1/models')
    expect(sent.init.method).toBe('GET')
    expect(sent.init.body).toBeUndefined()
    expect(sent.headers.get('authorization')).toBe(`Bearer ${TEST_API_KEY}`)
    expect(models).toEqual([
      {
        id: 'openai/gpt-oss-120b',
        ownedBy: 'OpenAI',
        created: 1754408224,
        active: true,
        contextWindow: 131072,
        maxCompletionTokens: 65536,
      },
      {
        id: 'whisper-large-v3',
        ownedBy: 'OpenAI',
        created: 1693721698,
        active: true,
        contextWindow: 448,
      },
    ])
    expect(trackBondFailure).not.toHaveBeenCalled()
  })

  it('honors GROQ_BASE_URL and the apiKey / baseUrl options', async () => {
    mockFetch.mockImplementation(async () => jsonResponse(200, { data: [] }))
    process.env.GROQ_BASE_URL = 'https://env.example.com/openai/v1/'

    await listModels()
    await listModels({ apiKey: 'gsk_other', baseUrl: 'https://option.example.com/v1' })

    expect(sentRequest(0).url).toBe('https://env.example.com/openai/v1/models')
    expect(sentRequest(1).url).toBe('https://option.example.com/v1/models')
    expect(sentRequest(1).headers.get('authorization')).toBe('Bearer gsk_other')
  })

  it('sets its own deadline unless the caller passes a signal', async () => {
    mockFetch.mockImplementation(async () => jsonResponse(200, { data: [] }))
    const controller = new AbortController()

    await listModels()
    await listModels({ signal: controller.signal })

    expect(sentRequest(0).init.signal).toBeInstanceOf(AbortSignal)
    expect(sentRequest(1).init.signal).toBe(controller.signal)
  })

  it('skips entries without an id and fields of the wrong type', async () => {
    mockFetch.mockResolvedValue(
      jsonResponse(200, {
        data: [
          { id: 'llama-3.1-8b-instant', owned_by: 7, created: 'yesterday', active: 'yes' },
          { object: 'model' },
          { id: '' },
          'not-an-object',
          null,
        ],
      }),
    )

    expect(await listModels()).toEqual([{ id: 'llama-3.1-8b-instant' }])
  })

  it('returns an empty list for an account with no models', async () => {
    mockFetch.mockResolvedValue(jsonResponse(200, { object: 'list', data: [] }))
    expect(await listModels()).toEqual([])
  })

  it('rejects with the config-missing error when GROQ_API_KEY is not set', async () => {
    delete process.env.GROQ_API_KEY

    await expect(listModels()).rejects.toMatchObject({
      statusCode: 503,
      errorKey: 'config.notConfigured',
      message: expect.stringContaining('GROQ_API_KEY is not set — Groq model listing is disabled'),
    })
    expect(mockFetch).not.toHaveBeenCalled()
    expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
      bond: 'ai-groq',
      operation: 'listModels',
      error: { name: 'GroqNotConfigured' },
    })
  })

  it('rejects with GroqApiError on a 4xx and records the failure', async () => {
    mockFetch.mockResolvedValue(
      jsonResponse(401, {
        error: {
          message: 'Invalid API Key',
          type: 'invalid_request_error',
          code: 'invalid_api_key',
        },
      }),
    )

    const error: unknown = await listModels().catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(GroqApiError)
    expect(error).toMatchObject({
      name: 'GroqApiError',
      status: 401,
      code: 'invalid_api_key',
      body: { message: 'Invalid API Key' },
    })
    expect(error).not.toHaveProperty('statusCode')
    expect(error).not.toHaveProperty('errorKey')
    expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
      bond: 'ai-groq',
      operation: 'listModels',
      error: { name: 'GroqHttp401' },
      detail: 'invalid_api_key',
    })
  })

  it('rejects with GroqApiError on a 5xx and records the failure', async () => {
    mockFetch.mockResolvedValue(
      jsonResponse(503, { error: { message: 'Service unavailable', type: 'service_unavailable' } }),
    )

    await expect(listModels()).rejects.toBeInstanceOf(GroqApiError)
    expect(mockFetch).toHaveBeenCalledTimes(1)
    expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
      bond: 'ai-groq',
      operation: 'listModels',
      error: { name: 'GroqHttp503' },
      detail: 'service_unavailable',
    })
  })

  it('rethrows a network failure and records it', async () => {
    const failure = new TypeError('fetch failed')
    mockFetch.mockRejectedValue(failure)

    await expect(listModels()).rejects.toBe(failure)
    expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
      bond: 'ai-groq',
      operation: 'listModels',
      error: { name: 'GroqNetworkError' },
    })
  })

  it('rejects and records a 2xx body that is not JSON', async () => {
    mockFetch.mockResolvedValue(new Response('<html>captive portal</html>', { status: 200 }))

    await expect(listModels()).rejects.toBeInstanceOf(SyntaxError)
    expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
      bond: 'ai-groq',
      operation: 'listModels',
      error: { name: 'GroqInvalidResponse' },
    })
  })

  it('rejects and records a 2xx body without a data array', async () => {
    mockFetch.mockResolvedValue(jsonResponse(200, { object: 'list' }))

    await expect(listModels()).rejects.toThrow('Groq returned a model list without a data array')
    expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
      bond: 'ai-groq',
      operation: 'listModels',
      error: { name: 'GroqInvalidResponse' },
    })
  })

  it("rethrows the caller's abort without recording a failure", async () => {
    const controller = new AbortController()
    controller.abort(new Error('cancelled'))
    mockFetch.mockImplementation(async (_input, init) => {
      throw init?.signal?.reason
    })

    await expect(listModels({ signal: controller.signal })).rejects.toBe(controller.signal.reason)
    expect(trackBondFailure).not.toHaveBeenCalled()
  })
})
