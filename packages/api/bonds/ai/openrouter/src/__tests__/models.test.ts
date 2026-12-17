/**
 * Tests for `listModels()` (`GET /models`).
 *
 * @module
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

import { trackBondFailure } from '@molecule/api-analytics'

import { OpenRouterApiError, OpenRouterResponseError } from '../errors.js'
import { listModels } from '../models.js'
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

const MODEL_LIST = {
  data: [
    {
      id: 'openai/gpt-4o-mini',
      canonical_slug: 'openai/gpt-4o-mini-2024-07-18',
      name: 'OpenAI: GPT-4o-mini',
      created: 1721260800,
      description: 'Small, fast model.',
      context_length: 128000,
      architecture: {
        input_modalities: ['text', 'image', 7],
        output_modalities: ['text'],
        tokenizer: 'GPT',
      },
      pricing: { prompt: '0.00000015', completion: '0.0000006', image: 0.002 },
      top_provider: { context_length: 128000, max_completion_tokens: 16384, is_moderated: true },
      supported_parameters: ['tools', 'tool_choice', 'response_format'],
    },
    { id: 'meta-llama/llama-3.3-70b-instruct:free', top_provider: { context_length: 65536 } },
    { name: 'no id, skipped' },
    'not an object',
  ],
}

describe('listModels', () => {
  it('GETs /models with the key and attribution headers and normalizes the list', async () => {
    process.env.OPENROUTER_APP_NAME = 'Example App'
    mockFetch.mockResolvedValueOnce(jsonResponse(200, MODEL_LIST))

    const models = await listModels()

    const request = capturedRequest()
    expect(request.url).toBe('https://openrouter.ai/api/v1/models')
    expect(request.init.method).toBe('GET')
    expect(request.init.body).toBeUndefined()
    expect(request.headers).toEqual({
      Authorization: `Bearer ${TEST_API_KEY}`,
      'X-Title': 'Example App',
    })
    expect(models).toEqual([
      {
        id: 'openai/gpt-4o-mini',
        name: 'OpenAI: GPT-4o-mini',
        description: 'Small, fast model.',
        created: 1721260800,
        contextLength: 128000,
        maxCompletionTokens: 16384,
        pricing: { prompt: '0.00000015', completion: '0.0000006' },
        inputModalities: ['text', 'image'],
        outputModalities: ['text'],
        supportedParameters: ['tools', 'tool_choice', 'response_format'],
      },
      {
        id: 'meta-llama/llama-3.3-70b-instruct:free',
        name: 'meta-llama/llama-3.3-70b-instruct:free',
        contextLength: 65536,
        pricing: {},
        inputModalities: [],
        outputModalities: [],
        supportedParameters: [],
      },
    ])
  })

  it('works without a key, since the endpoint is public', async () => {
    delete process.env.OPENROUTER_API_KEY
    mockFetch.mockResolvedValueOnce(jsonResponse(200, { data: [] }))
    await expect(listModels()).resolves.toEqual([])
    expect(capturedRequest().headers).toEqual({})
  })

  it('uses the key, base URL and signal overrides', async () => {
    const controller = new AbortController()
    mockFetch.mockResolvedValueOnce(jsonResponse(200, { data: [] }))
    await listModels({
      apiKey: 'sk-or-v1-other',
      baseUrl: 'https://gateway.example.com/api/v1/',
      signal: controller.signal,
    })
    const request = capturedRequest()
    expect(request.url).toBe('https://gateway.example.com/api/v1/models')
    expect(request.headers.Authorization).toBe('Bearer sk-or-v1-other')
    expect(request.init.signal).toBe(controller.signal)
  })

  it('throws OpenRouterApiError for a rejection and records it', async () => {
    mockFetch.mockResolvedValueOnce(
      jsonResponse(401, { error: { code: 401, message: 'Invalid key' } }),
    )
    const error = await listModels().catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(OpenRouterApiError)
    expect(error).toMatchObject({ status: 401, code: '401' })
    expect(mockTrack).toHaveBeenCalledWith({
      bond: 'ai-openrouter',
      operation: 'listModels',
      error: { name: 'OpenRouterHttp401' },
      detail: '401',
    })
  })

  it('throws OpenRouterResponseError for a body that is not JSON, and records it', async () => {
    mockFetch.mockResolvedValueOnce(new Response('<html>maintenance</html>', { status: 200 }))
    const error = await listModels().catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(OpenRouterResponseError)
    expect(error).toMatchObject({ name: 'OpenRouterResponseError', status: 200 })
    expect(error).not.toHaveProperty('statusCode')
    expect(mockTrack).toHaveBeenCalledWith({
      bond: 'ai-openrouter',
      operation: 'listModels',
      error: { name: 'OpenRouterInvalidResponse' },
    })
  })

  it('throws OpenRouterResponseError for JSON without a data array', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse(200, { models: [] }))
    await expect(listModels()).rejects.toThrow(/without a data array/)
    expect(mockTrack).toHaveBeenCalledWith({
      bond: 'ai-openrouter',
      operation: 'listModels',
      error: { name: 'OpenRouterInvalidResponse' },
    })
  })

  it('rethrows a network failure and records it', async () => {
    mockFetch.mockRejectedValueOnce(new TypeError('fetch failed'))
    await expect(listModels()).rejects.toThrow('fetch failed')
    expect(mockTrack).toHaveBeenCalledWith({
      bond: 'ai-openrouter',
      operation: 'listModels',
      error: { name: 'OpenRouterNetworkError' },
    })
  })
})
