/**
 * Tests for `OpenRouterAIProvider.chat()` end to end against a mocked `fetch`:
 * the exact request, configuration resolution, retries, error mapping and
 * failure telemetry.
 *
 * @module
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

import type { AIProvider, ChatParams } from '@molecule/api-ai'
import { trackBondFailure } from '@molecule/api-analytics'

import { createProvider, OpenRouterAIProvider, provider } from '../provider.js'
import {
  capturedRequest,
  collect,
  deltaChunk,
  jsonResponse,
  mockFetch,
  setupEnvironment,
  SSE_DONE,
  sseData,
  sseResponse,
  TEST_API_KEY,
} from './helpers.js'

const mockTrack = vi.mocked(trackBondFailure)

let restore: () => void

beforeEach(() => {
  vi.resetAllMocks()
  restore = setupEnvironment()
  // No jitter, so a `retry-after: 0` retry runs at once.
  vi.spyOn(Math, 'random').mockReturnValue(0)
})

afterEach(() => {
  restore()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

const HELLO: ChatParams = { messages: [{ role: 'user', content: 'Hello' }] }

/** A short successful stream. */
function okStream(headers: Record<string, string> = {}): Response {
  return sseResponse(
    [
      sseData(deltaChunk({ content: 'Hi!' }, { provider: 'OpenAI' })),
      sseData({
        id: 'gen-123',
        model: 'openai/gpt-4o-mini',
        choices: [],
        usage: { prompt_tokens: 5, completion_tokens: 2, cost: 0.0001 },
      }),
      SSE_DONE,
    ],
    headers,
  )
}

/** An OpenRouter error response. */
function errorResponse(
  status: number,
  message: string,
  headers: Record<string, string> = {},
): Response {
  return jsonResponse(status, { error: { code: status, message } }, headers)
}

describe('provider exports', () => {
  it('createProvider returns an OpenRouterAIProvider named openrouter', () => {
    const instance = createProvider()
    expect(instance).toBeInstanceOf(OpenRouterAIProvider)
    expect(instance.name).toBe('openrouter')
  })

  it('exports a ready provider that satisfies AIProvider', () => {
    const shaped: AIProvider = provider
    expect(shaped.name).toBe('openrouter')
    expect(typeof shaped.chat).toBe('function')
    expect(provider).toBeInstanceOf(OpenRouterAIProvider)
  })

  it('reads no secret when constructed', () => {
    delete process.env.OPENROUTER_API_KEY
    expect(() => createProvider()).not.toThrow()
    expect(mockFetch).not.toHaveBeenCalled()
  })
})

describe('chat — request', () => {
  it('POSTs to /chat/completions with auth, attribution and correlation headers', async () => {
    process.env.OPENROUTER_SITE_URL = 'https://example.com'
    process.env.OPENROUTER_APP_NAME = 'Example App'
    mockFetch.mockResolvedValueOnce(okStream({ 'x-request-id': 'trace-9' }))

    const events = await collect(
      createProvider().chat({
        ...HELLO,
        system: 'Be brief.',
        requestId: 'req-42',
        endUserId: 'user-hash',
        temperature: 0.2,
        maxTokens: 256,
      }),
    )

    expect(mockFetch).toHaveBeenCalledTimes(1)
    const request = capturedRequest()
    expect(request.url).toBe('https://openrouter.ai/api/v1/chat/completions')
    expect(request.init.method).toBe('POST')
    expect(request.init.redirect).toBe('error')
    expect(request.headers).toEqual({
      Authorization: `Bearer ${TEST_API_KEY}`,
      'Content-Type': 'application/json',
      'HTTP-Referer': 'https://example.com',
      'X-Title': 'Example App',
      'X-Mol-Request-Id': 'req-42',
    })
    expect(request.body).toEqual({
      user: 'user-hash',
      model: 'openrouter/auto',
      messages: [
        { role: 'system', content: 'Be brief.' },
        { role: 'user', content: 'Hello' },
      ],
      max_tokens: 256,
      temperature: 0.2,
      usage: { include: true },
      stream: true,
    })
    expect(events).toEqual([
      { type: 'text', content: 'Hi!' },
      { type: 'keep_alive' },
      { type: 'keep_alive' },
      {
        type: 'done',
        usage: { inputTokens: 5, outputTokens: 2, cacheReadInputTokens: 0 },
        provider: {
          requestId: 'req-42',
          endpoint: 'https://openrouter.ai/api/v1/chat/completions',
          traceId: 'trace-9',
          responseId: 'gen-123',
          model: 'openai/gpt-4o-mini',
        },
      },
    ])
  })

  it('mints a request id when the caller passes none', async () => {
    mockFetch.mockResolvedValueOnce(okStream())
    const events = await collect(createProvider().chat(HELLO))
    const minted = capturedRequest().headers['X-Mol-Request-Id']
    expect(minted).toMatch(/^[0-9a-f-]{36}$/)
    const done = events.at(-1)
    expect(done?.type === 'done' && done.provider?.requestId).toBe(minted)
  })

  it('falls back to the cf-ray trace id', async () => {
    mockFetch.mockResolvedValueOnce(okStream({ 'cf-ray': 'ray-1' }))
    const events = await collect(createProvider().chat(HELLO))
    const done = events.at(-1)
    expect(done?.type === 'done' && done.provider?.traceId).toBe('ray-1')
  })

  it('picks the model from the request, then the config, then OPENROUTER_MODEL, then openrouter/auto', async () => {
    mockFetch.mockImplementation(async () => okStream())
    process.env.OPENROUTER_MODEL = 'env/model'

    await collect(
      createProvider({ defaultModel: 'config/model' }).chat({ ...HELLO, model: 'request/model' }),
    )
    expect(capturedRequest(0).body?.model).toBe('request/model')

    await collect(createProvider({ defaultModel: 'config/model' }).chat(HELLO))
    expect(capturedRequest(1).body?.model).toBe('config/model')

    await collect(createProvider().chat(HELLO))
    expect(capturedRequest(2).body?.model).toBe('env/model')

    delete process.env.OPENROUTER_MODEL
    await collect(createProvider().chat(HELLO))
    expect(capturedRequest(3).body?.model).toBe('openrouter/auto')
  })

  it('honors OPENROUTER_BASE_URL and a configured base URL', async () => {
    mockFetch.mockImplementation(async () => okStream())
    process.env.OPENROUTER_BASE_URL = 'https://gateway.example.com/api/v1/'
    await collect(createProvider().chat(HELLO))
    expect(capturedRequest(0).url).toBe('https://gateway.example.com/api/v1/chat/completions')

    await collect(createProvider({ baseUrl: 'https://other.example.com/v1' }).chat(HELLO))
    expect(capturedRequest(1).url).toBe('https://other.example.com/v1/chat/completions')
  })

  it('prefers configured key and attribution over the environment', async () => {
    process.env.OPENROUTER_SITE_URL = 'https://env.example.com'
    mockFetch.mockResolvedValueOnce(okStream())
    await collect(
      createProvider({
        apiKey: 'sk-or-v1-config',
        siteUrl: 'https://config.example.com',
        appName: 'Cfg',
      }).chat(HELLO),
    )
    expect(capturedRequest().headers).toMatchObject({
      Authorization: 'Bearer sk-or-v1-config',
      'HTTP-Referer': 'https://config.example.com',
      'X-Title': 'Cfg',
    })
  })

  it('reads the key on each call, so a key set after construction is used', async () => {
    delete process.env.OPENROUTER_API_KEY
    const instance = createProvider()
    process.env.OPENROUTER_API_KEY = 'sk-or-v1-late'
    mockFetch.mockResolvedValueOnce(okStream())
    await collect(instance.chat(HELLO))
    expect(capturedRequest().headers.Authorization).toBe('Bearer sk-or-v1-late')
  })

  it('sends configured fallback models, routing preferences and defaults', async () => {
    mockFetch.mockResolvedValueOnce(okStream())
    await collect(
      createProvider({
        defaultModel: 'openai/gpt-4o-mini',
        fallbackModels: ['mistralai/mistral-small'],
        providerPreferences: { sort: 'price', data_collection: 'deny' },
        maxTokens: 99,
        temperature: 0.5,
      }).chat(HELLO),
    )
    expect(capturedRequest().body).toMatchObject({
      models: ['openai/gpt-4o-mini', 'mistralai/mistral-small'],
      provider: { sort: 'price', data_collection: 'deny' },
      max_tokens: 99,
      temperature: 0.5,
    })
  })

  it('leaves serverTools out of the request', async () => {
    mockFetch.mockResolvedValueOnce(okStream())
    await collect(
      createProvider().chat({
        ...HELLO,
        serverTools: [{ type: 'web_search', name: 'web_search' }],
      }),
    )
    const body = capturedRequest().body ?? {}
    expect(Object.keys(body)).not.toContain('serverTools')
    expect(Object.keys(body)).not.toContain('plugins')
    expect(Object.keys(body)).not.toContain('tools')
  })

  it('passes a deadline signal when the caller has none, and the caller signal otherwise', async () => {
    mockFetch.mockImplementation(async () => okStream())
    await collect(createProvider().chat(HELLO))
    expect(capturedRequest(0).init.signal).toBeInstanceOf(AbortSignal)

    const controller = new AbortController()
    await collect(createProvider().chat({ ...HELLO, signal: controller.signal }))
    expect(capturedRequest(1).init.signal).toBe(controller.signal)
  })
})

describe('chat — replies', () => {
  it('parses a non-streaming reply', async () => {
    mockFetch.mockResolvedValueOnce(
      jsonResponse(200, {
        id: 'gen-9',
        model: 'openai/gpt-4o-mini',
        choices: [{ message: { content: 'Whole reply' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 3, completion_tokens: 2 },
      }),
    )
    const events = await collect(createProvider().chat({ ...HELLO, stream: false }))
    expect(capturedRequest().body?.stream).toBe(false)
    expect(events).toEqual([
      { type: 'text', content: 'Whole reply' },
      {
        type: 'done',
        usage: { inputTokens: 3, outputTokens: 2, cacheReadInputTokens: 0 },
        provider: expect.objectContaining({ responseId: 'gen-9', model: 'openai/gpt-4o-mini' }),
      },
    ])
  })

  it('reports cost through onUsage', async () => {
    const onUsage = vi.fn()
    mockFetch.mockResolvedValueOnce(okStream())
    await collect(createProvider({ onUsage }).chat({ ...HELLO, requestId: 'req-cost' }))
    expect(onUsage).toHaveBeenCalledWith({
      requestId: 'req-cost',
      responseId: 'gen-123',
      model: 'openai/gpt-4o-mini',
      upstreamProvider: 'OpenAI',
      usage: { inputTokens: 5, outputTokens: 2, cacheReadInputTokens: 0 },
      cost: 0.0001,
    })
  })

  it('answers a non-JSON success body with an error event and records it', async () => {
    mockFetch.mockResolvedValueOnce(new Response('<html>captive portal</html>', { status: 200 }))
    const events = await collect(createProvider().chat({ ...HELLO, stream: false }))
    expect(events).toEqual([
      {
        type: 'error',
        message: 'AI service error. Please try again.',
        errorKey: 'ai.error.apiError',
      },
    ])
    expect(mockTrack).toHaveBeenCalledWith({
      bond: 'ai-openrouter',
      operation: 'chat',
      error: { name: 'OpenRouterResponseInterrupted' },
    })
  })

  it('answers a body that dies mid-stream with an error event and records it', async () => {
    const encoder = new TextEncoder()
    let sent = false
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (!sent) {
          sent = true
          controller.enqueue(encoder.encode(sseData(deltaChunk({ content: 'Part' }))))
          return
        }
        controller.error(new TypeError('terminated'))
      },
    })
    mockFetch.mockResolvedValueOnce(new Response(body, { status: 200 }))
    const events = await collect(createProvider().chat(HELLO))
    expect(events).toEqual([
      { type: 'text', content: 'Part' },
      {
        type: 'error',
        message: 'AI service error. Please try again.',
        errorKey: 'ai.error.apiError',
      },
    ])
    expect(mockTrack).toHaveBeenCalledWith({
      bond: 'ai-openrouter',
      operation: 'chat',
      error: { name: 'OpenRouterResponseInterrupted' },
    })
  })
})

describe('chat — failures', () => {
  it('throws the config-missing error before sending anything when no key is set', async () => {
    delete process.env.OPENROUTER_API_KEY
    await expect(collect(createProvider().chat(HELLO))).rejects.toMatchObject({
      statusCode: 503,
      errorKey: 'config.notConfigured',
      message: expect.stringMatching(/OPENROUTER_API_KEY is not set/),
    })
    expect(mockFetch).not.toHaveBeenCalled()
    expect(mockTrack).toHaveBeenCalledWith({
      bond: 'ai-openrouter',
      operation: 'chat',
      error: { name: 'OpenRouterNotConfigured' },
    })
  })

  it.each([
    [400, 'Invalid model id', 'AI request was invalid — check the model and request parameters.'],
    [
      400,
      "This endpoint's maximum context length is 8192 tokens",
      "Conversation too long for the model's context window.",
    ],
    [401, 'No auth credentials found', 'AI service configuration error.'],
    [402, 'Insufficient credits', 'AI service is unavailable right now. Please try again later.'],
    [403, 'Input was flagged by moderation', 'The AI provider declined this request.'],
    [
      404,
      'No endpoints found for model',
      'AI request was invalid — check the model and request parameters.',
    ],
    [413, 'Payload too large', "Conversation too long for the model's context window."],
    [500, 'Internal error', 'AI service error. Please try again.'],
    [502, 'Model is down', 'AI service is temporarily overloaded. Please try again in a moment.'],
  ])(
    'maps HTTP %i (%s) to a safe error event, once, and records it',
    async (status, detail, message) => {
      const onProviderHttpError = vi.fn()
      mockFetch.mockResolvedValueOnce(errorResponse(status, detail))

      const events = await collect(createProvider().chat({ ...HELLO, onProviderHttpError }))

      expect(events).toEqual([{ type: 'error', message, errorKey: 'ai.error.apiError' }])
      expect(mockFetch).toHaveBeenCalledTimes(1)
      expect(onProviderHttpError).toHaveBeenCalledWith(status, detail)
      expect(mockTrack).toHaveBeenCalledWith({
        bond: 'ai-openrouter',
        operation: 'chat',
        error: { name: `OpenRouterHttp${status}` },
        detail: String(status),
      })
    },
  )

  it('retries a 429, telling onRateLimit and onProviderWait, then streams the reply', async () => {
    const onRateLimit = vi.fn()
    const onProviderWait = vi.fn()
    mockFetch
      .mockResolvedValueOnce(errorResponse(429, 'Rate limit exceeded', { 'retry-after': '0' }))
      .mockResolvedValueOnce(okStream())

    const events = await collect(
      createProvider({ onRateLimit, defaultModel: 'openai/gpt-4o-mini' }).chat({
        ...HELLO,
        onProviderWait,
      }),
    )

    expect(mockFetch).toHaveBeenCalledTimes(2)
    expect(events.at(-1)?.type).toBe('done')
    const expected = {
      provider: 'openrouter',
      model: 'openai/gpt-4o-mini',
      status: 429,
      attempt: 1,
      willRetry: true,
      retryInMs: 0,
      retryAfterSeconds: 0,
      upstreamError: { type: '429', message: 'Rate limit exceeded' },
    }
    expect(onRateLimit).toHaveBeenCalledWith(expected)
    expect(onProviderWait).toHaveBeenCalledWith(expected)
  })

  it('stops after maxRetries and answers with the rate-limit message', async () => {
    const onRateLimit = vi.fn()
    mockFetch.mockImplementation(async () =>
      errorResponse(429, 'slow down', { 'retry-after': '0' }),
    )

    const events = await collect(createProvider({ onRateLimit, maxRetries: 1 }).chat(HELLO))

    expect(mockFetch).toHaveBeenCalledTimes(2)
    expect(events).toEqual([
      {
        type: 'error',
        message: 'AI rate limit exceeded. Please try again shortly.',
        errorKey: 'ai.error.apiError',
      },
    ])
    expect(onRateLimit).toHaveBeenLastCalledWith(
      expect.objectContaining({ attempt: 2, willRetry: false, retryInMs: 0 }),
    )
  })

  it('fails at once when retry-after names a wait longer than a minute', async () => {
    const onRateLimit = vi.fn()
    const onProviderWait = vi.fn()
    mockFetch.mockResolvedValueOnce(errorResponse(429, 'Daily limit', { 'retry-after': '3600' }))

    const events = await collect(createProvider({ onRateLimit }).chat({ ...HELLO, onProviderWait }))

    expect(mockFetch).toHaveBeenCalledTimes(1)
    expect(events.map((event) => event.type)).toEqual(['error'])
    expect(onRateLimit).toHaveBeenCalledWith(
      expect.objectContaining({ willRetry: false, retryAfterSeconds: 3600 }),
    )
    expect(onProviderWait).not.toHaveBeenCalled()
  })

  it('backs off exponentially on a 503 that names no retry-after', async () => {
    vi.useFakeTimers()
    mockFetch
      .mockResolvedValueOnce(errorResponse(503, 'No available providers'))
      .mockResolvedValueOnce(okStream())

    const pending = collect(
      createProvider().chat({ ...HELLO, signal: new AbortController().signal }),
    )
    await vi.advanceTimersByTimeAsync(999)
    expect(mockFetch).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    const events = await pending

    expect(mockFetch).toHaveBeenCalledTimes(2)
    expect(events.at(-1)?.type).toBe('done')
  })

  it('keeps going when a rate-limit callback throws', async () => {
    mockFetch
      .mockResolvedValueOnce(errorResponse(429, 'x', { 'retry-after': '0' }))
      .mockResolvedValueOnce(okStream())
    const events = await collect(
      createProvider({
        onRateLimit: () => {
          throw new Error('telemetry down')
        },
      }).chat({
        ...HELLO,
        onProviderWait: () => {
          throw new Error('also down')
        },
      }),
    )
    expect(events.at(-1)?.type).toBe('done')
  })

  it('answers a network failure with an error event and records it', async () => {
    mockFetch.mockRejectedValueOnce(new TypeError('fetch failed'))
    const events = await collect(createProvider().chat(HELLO))
    expect(events).toEqual([
      {
        type: 'error',
        message: 'AI service error. Please try again.',
        errorKey: 'ai.error.apiError',
      },
    ])
    expect(mockTrack).toHaveBeenCalledWith({
      bond: 'ai-openrouter',
      operation: 'chat',
      error: { name: 'OpenRouterNetworkError' },
    })
  })

  it("rethrows the caller's own abort and records nothing", async () => {
    const controller = new AbortController()
    const reason = new DOMException('client went away', 'AbortError')
    mockFetch.mockImplementationOnce(async () => {
      controller.abort(reason)
      throw reason
    })
    await expect(
      collect(createProvider().chat({ ...HELLO, signal: controller.signal })),
    ).rejects.toBe(reason)
    expect(mockTrack).not.toHaveBeenCalled()
  })

  it("rethrows the caller's abort during a retry wait instead of the rate-limit message", async () => {
    vi.useFakeTimers()
    const controller = new AbortController()
    mockFetch.mockResolvedValueOnce(errorResponse(429, 'slow', { 'retry-after': '30' }))

    const pending = collect(createProvider().chat({ ...HELLO, signal: controller.signal }))
    const assertion = expect(pending).rejects.toBe('user cancelled')
    await vi.advanceTimersByTimeAsync(10)
    controller.abort('user cancelled')
    await assertion
    expect(mockFetch).toHaveBeenCalledTimes(1)
  })
})
