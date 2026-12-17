/**
 * Tests for the Groq AI provider's `chat()`.
 *
 * @module
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { AiRateLimitEvent, AITool, ChatEvent, ChatParams } from '@molecule/api-ai'
import { trackBondFailure } from '@molecule/api-analytics'

import { createProvider, GroqAIProvider, provider as defaultProvider } from '../provider.js'
import type { GroqConfig } from '../types.js'
import {
  collect,
  completion,
  jsonResponse,
  mockFetch,
  ofType,
  sentRequest,
  setupEnvironment,
  sseResponse,
  streamResponse,
  TEST_API_KEY,
} from './helpers.js'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

/** The conversation most tests send. */
const hello: ChatParams = { messages: [{ role: 'user', content: 'Hello' }] }

/** A tool definition the tests send. */
const weatherTool: AITool = {
  name: 'get_weather',
  description: 'Get the weather for a city',
  parameters: { type: 'object', properties: { city: { type: 'string' } } },
  execute: async () => ({ temperature: 20 }),
}

/**
 * Run a non-streaming chat and collect its events.
 *
 * @param params - Chat parameters merged over the default conversation.
 * @param config - Provider configuration.
 * @returns The events.
 */
const chatOnce = (params: Partial<ChatParams> = {}, config?: GroqConfig): Promise<ChatEvent[]> =>
  collect(createProvider(config).chat({ ...hello, stream: false, ...params }))

/**
 * Run a streaming chat and collect its events.
 *
 * @param params - Chat parameters merged over the default conversation.
 * @param config - Provider configuration.
 * @returns The events.
 */
const chatStream = (params: Partial<ChatParams> = {}, config?: GroqConfig): Promise<ChatEvent[]> =>
  collect(createProvider(config).chat({ ...hello, ...params }))

/**
 * A Groq error response.
 *
 * @param status - HTTP status.
 * @param error - The `error` object.
 * @param headers - Extra response headers.
 * @returns The response.
 */
const errorResponse = (
  status: number,
  error: Record<string, unknown>,
  headers: Record<string, string> = {},
): Response => jsonResponse(status, { error }, headers)

let restoreEnvironment: () => void

beforeEach(() => {
  vi.resetAllMocks()
  restoreEnvironment = setupEnvironment()
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  restoreEnvironment()
})

describe('provider shape', () => {
  it('createProvider returns a GroqAIProvider named groq', () => {
    const provider = createProvider()

    expect(provider).toBeInstanceOf(GroqAIProvider)
    expect(provider.name).toBe('groq')
    expect(typeof provider.chat).toBe('function')
  })

  it('the exported provider is ready without any configuration call', async () => {
    mockFetch.mockResolvedValue(jsonResponse(200, completion('Hi there')))

    const events = await collect(defaultProvider.chat({ ...hello, stream: false }))

    expect(defaultProvider.name).toBe('groq')
    expect(ofType(events, 'text')).toEqual([{ type: 'text', content: 'Hi there' }])
  })
})

describe('chat() — request', () => {
  beforeEach(() => {
    mockFetch.mockImplementation(async () => jsonResponse(200, completion()))
  })

  it('POSTs to /chat/completions with Bearer auth and a JSON body', async () => {
    await chatOnce()

    expect(mockFetch).toHaveBeenCalledTimes(1)
    const sent = sentRequest()
    expect(sent.url).toBe('https://api.groq.com/openai/v1/chat/completions')
    expect(sent.init.method).toBe('POST')
    expect(sent.init.redirect).toBe('error')
    expect(sent.init.signal).toBeInstanceOf(AbortSignal)
    expect(sent.headers.get('authorization')).toBe(`Bearer ${TEST_API_KEY}`)
    expect(sent.headers.get('content-type')).toBe('application/json')
    expect(sent.headers.get('x-mol-request-id')).toMatch(/^[0-9a-f-]{36}$/)
    expect(sent.body).toEqual({
      model: 'openai/gpt-oss-120b',
      messages: [{ role: 'user', content: 'Hello' }],
      max_completion_tokens: 4096,
      stream: false,
    })
  })

  it('streams by default and asks for usage on the final chunk', async () => {
    mockFetch.mockResolvedValue(sseResponse([{ choices: [{ delta: { content: 'Hi' } }] }]))

    await chatStream()

    expect(sentRequest().body).toMatchObject({
      stream: true,
      stream_options: { include_usage: true },
    })
  })

  it('reads GROQ_API_KEY on every call, never at construction', async () => {
    const provider = createProvider()

    await collect(provider.chat({ ...hello, stream: false }))
    process.env.GROQ_API_KEY = 'gsk_rotated'
    await collect(provider.chat({ ...hello, stream: false }))

    expect(sentRequest(0).headers.get('authorization')).toBe(`Bearer ${TEST_API_KEY}`)
    expect(sentRequest(1).headers.get('authorization')).toBe('Bearer gsk_rotated')
  })

  it('prefers config.apiKey over the environment', async () => {
    await chatOnce({}, { apiKey: 'gsk_config' })
    expect(sentRequest().headers.get('authorization')).toBe('Bearer gsk_config')
  })

  it('resolves the model: request, then config, then GROQ_MODEL, then the default', async () => {
    process.env.GROQ_MODEL = 'llama-3.1-8b-instant'

    await chatOnce()
    await chatOnce({}, { defaultModel: 'openai/gpt-oss-20b' })
    await chatOnce({ model: 'qwen/qwen3.8-27b' }, { defaultModel: 'openai/gpt-oss-20b' })
    delete process.env.GROQ_MODEL
    await chatOnce()

    expect(sentRequest(0).body.model).toBe('llama-3.1-8b-instant')
    expect(sentRequest(1).body.model).toBe('openai/gpt-oss-20b')
    expect(sentRequest(2).body.model).toBe('qwen/qwen3.8-27b')
    expect(sentRequest(3).body.model).toBe('openai/gpt-oss-120b')
  })

  it('resolves maxTokens and temperature: request, then config', async () => {
    await chatOnce({}, { maxTokens: 1000, temperature: 0.3 })
    await chatOnce({ maxTokens: 50, temperature: 0 }, { maxTokens: 1000, temperature: 0.3 })

    expect(sentRequest(0).body).toMatchObject({ max_completion_tokens: 1000, temperature: 0.3 })
    expect(sentRequest(1).body).toMatchObject({ max_completion_tokens: 50, temperature: 0 })
  })

  it('sends the system prompt, tools, tool choice, stop, user and reasoning effort', async () => {
    await chatOnce({
      system: 'Be brief.',
      tools: [weatherTool],
      toolChoice: { type: 'tool', name: 'get_weather' },
      stop: ['END'],
      endUserId: 'u_hash',
      thinking: { type: 'enabled', budgetTokens: 2048, effort: 'medium' },
    })

    expect(sentRequest().body).toEqual({
      user: 'u_hash',
      model: 'openai/gpt-oss-120b',
      messages: [
        { role: 'system', content: 'Be brief.' },
        { role: 'user', content: 'Hello' },
      ],
      max_completion_tokens: 4096,
      stream: false,
      reasoning_effort: 'medium',
      stop: ['END'],
      tools: [
        {
          type: 'function',
          function: {
            name: 'get_weather',
            description: 'Get the weather for a city',
            parameters: weatherTool.parameters,
          },
        },
      ],
      tool_choice: { type: 'function', function: { name: 'get_weather' } },
    })
  })

  it('sends JSON mode through extraBody', async () => {
    await chatOnce({ extraBody: { response_format: { type: 'json_object' } } })
    expect(sentRequest().body.response_format).toEqual({ type: 'json_object' })
  })

  it('sends Structured Outputs without streaming, since Groq cannot stream them', async () => {
    const extraBody = { response_format: { type: 'json_schema', json_schema: { name: 'city' } } }

    const events = await chatStream({ extraBody })

    expect(sentRequest().body).toMatchObject({
      stream: false,
      response_format: extraBody.response_format,
    })
    expect(sentRequest().body).not.toHaveProperty('stream_options')
    expect(events.map((event) => event.type)).toEqual(['text', 'done'])
  })

  it('leaves serverTools out of the request and says so in the log', async () => {
    process.env.LOG_LEVEL = 'warn'
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

    await chatOnce({ serverTools: [{ type: 'browser_search', name: 'browser_search' }] })

    expect(sentRequest().body).not.toHaveProperty('tools')
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      'Groq provider does not send serverTools; they were left out of the request',
      { serverTools: ['browser_search'] },
    )
  })

  it('sends the caller request id as a header and reports it back on done', async () => {
    const events = await chatOnce({ requestId: 'req-from-caller' })

    expect(sentRequest().headers.get('x-mol-request-id')).toBe('req-from-caller')
    expect(sentRequest().body).not.toHaveProperty('user')
    expect(ofType(events, 'done')[0].provider?.requestId).toBe('req-from-caller')
  })

  it("passes the caller's signal to fetch", async () => {
    const controller = new AbortController()

    await chatOnce({ signal: controller.signal })

    expect(sentRequest().init.signal).toBe(controller.signal)
  })
})

describe('chat() — base URL', () => {
  beforeEach(() => {
    mockFetch.mockImplementation(async () => jsonResponse(200, completion()))
  })

  it('honors GROQ_BASE_URL, read on each call', async () => {
    const provider = createProvider()

    await collect(provider.chat({ ...hello, stream: false }))
    process.env.GROQ_BASE_URL = 'https://gateway.example.com/openai/v1/'
    const events = await collect(provider.chat({ ...hello, stream: false }))

    expect(sentRequest(0).url).toBe('https://api.groq.com/openai/v1/chat/completions')
    expect(sentRequest(1).url).toBe('https://gateway.example.com/openai/v1/chat/completions')
    expect(ofType(events, 'done')[0].provider?.endpoint).toBe(
      'https://gateway.example.com/openai/v1/chat/completions',
    )
  })

  it('prefers config.baseUrl over GROQ_BASE_URL', async () => {
    process.env.GROQ_BASE_URL = 'https://env.example.com/v1'

    await chatOnce({}, { baseUrl: 'https://config.example.com/v1' })

    expect(sentRequest().url).toBe('https://config.example.com/v1/chat/completions')
  })
})

describe('chat() — missing GROQ_API_KEY', () => {
  it('throws the tagged config-missing error, sends nothing and records the failure', async () => {
    delete process.env.GROQ_API_KEY

    const error: unknown = await chatOnce().catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(Error)
    expect(error).toMatchObject({
      statusCode: 503,
      errorKey: 'config.notConfigured',
      message: expect.stringContaining('GROQ_API_KEY is not set — Groq AI chat is disabled'),
    })
    expect((error as Error).message).toContain('https://console.groq.com/keys')
    expect(mockFetch).not.toHaveBeenCalled()
    expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
      bond: 'ai-groq',
      operation: 'chat',
      error: { name: 'GroqNotConfigured' },
    })
  })

  it('throws on the first read of the stream, not when chat() is called', async () => {
    delete process.env.GROQ_API_KEY

    const stream = createProvider().chat(hello)

    await expect(collect(stream)).rejects.toMatchObject({ errorKey: 'config.notConfigured' })
  })

  it('works again once the key is set, without a new provider', async () => {
    delete process.env.GROQ_API_KEY
    const provider = createProvider()
    await expect(collect(provider.chat(hello))).rejects.toThrow(/GROQ_API_KEY/)

    process.env.GROQ_API_KEY = 'gsk_late'
    mockFetch.mockResolvedValue(jsonResponse(200, completion()))
    const events = await collect(provider.chat({ ...hello, stream: false }))

    expect(events.map((event) => event.type)).toEqual(['text', 'done'])
    expect(sentRequest().headers.get('authorization')).toBe('Bearer gsk_late')
  })
})

describe('chat() — non-streaming response', () => {
  it('yields text then done with normalized usage and the call metadata', async () => {
    mockFetch.mockResolvedValue(
      jsonResponse(
        200,
        {
          id: 'chatcmpl-abc',
          model: 'openai/gpt-oss-120b',
          choices: [{ message: { role: 'assistant', content: 'Hi there' }, finish_reason: 'stop' }],
          usage: {
            prompt_tokens: 100,
            completion_tokens: 20,
            total_tokens: 120,
            prompt_tokens_details: { cached_tokens: 64 },
            completion_tokens_details: { reasoning_tokens: 8 },
          },
          x_groq: { id: 'req_body' },
        },
        { 'x-request-id': 'req_header' },
      ),
    )

    const events = await chatOnce({ requestId: 'req-1' })

    expect(events).toEqual([
      { type: 'text', content: 'Hi there' },
      {
        type: 'done',
        usage: {
          inputTokens: 36,
          outputTokens: 20,
          reasoningOutputTokens: 8,
          cacheReadInputTokens: 64,
        },
        provider: {
          requestId: 'req-1',
          endpoint: 'https://api.groq.com/openai/v1/chat/completions',
          responseId: 'chatcmpl-abc',
          model: 'openai/gpt-oss-120b',
          traceId: 'req_header',
        },
      },
    ])
    expect(trackBondFailure).not.toHaveBeenCalled()
  })

  it("falls back to Groq's x_groq.id as the trace id when no header carries one", async () => {
    mockFetch.mockResolvedValue(jsonResponse(200, { ...completion(), x_groq: { id: 'req_body' } }))

    const events = await chatOnce()

    expect(ofType(events, 'done')[0].provider?.traceId).toBe('req_body')
  })

  it('reports zero usage when Groq sent none', async () => {
    mockFetch.mockResolvedValue(jsonResponse(200, { choices: [{ message: { content: 'ok' } }] }))

    const events = await chatOnce()

    expect(ofType(events, 'done')[0].usage).toEqual({
      inputTokens: 0,
      outputTokens: 0,
      cacheReadInputTokens: 0,
    })
  })

  it('yields reasoning as a thinking event before the text', async () => {
    mockFetch.mockResolvedValue(
      jsonResponse(200, {
        choices: [{ message: { content: 'Three.', reasoning: 'Count the letters.' } }],
        usage: {},
      }),
    )

    const events = await chatOnce()

    expect(events.slice(0, 2)).toEqual([
      { type: 'thinking', content: 'Count the letters.' },
      { type: 'text', content: 'Three.' },
    ])
  })

  it('also reads reasoning_content, the name gateways use', async () => {
    mockFetch.mockResolvedValue(
      jsonResponse(200, {
        choices: [{ message: { content: 'Three.', reasoning_content: 'Count.' } }],
      }),
    )

    expect(ofType(await chatOnce(), 'thinking')).toEqual([{ type: 'thinking', content: 'Count.' }])
  })

  it('yields a tool_use per tool call with parsed arguments', async () => {
    mockFetch.mockResolvedValue(
      jsonResponse(200, {
        choices: [
          {
            message: {
              content: null,
              tool_calls: [
                {
                  id: 'call_1',
                  type: 'function',
                  function: { name: 'get_weather', arguments: '{"city":"Paris"}' },
                },
                { id: 'call_2', type: 'function', function: { name: 'now', arguments: '' } },
              ],
            },
            finish_reason: 'tool_calls',
          },
        ],
        usage: { prompt_tokens: 9, completion_tokens: 3 },
      }),
    )

    const events = await chatOnce({ tools: [weatherTool] })

    expect(events.slice(0, 2)).toEqual([
      { type: 'tool_use', id: 'call_1', name: 'get_weather', input: { city: 'Paris' } },
      { type: 'tool_use', id: 'call_2', name: 'now', input: {} },
    ])
    expect(events.at(-1)?.type).toBe('done')
  })

  it('falls back to an empty input for malformed tool arguments and mints a missing id', async () => {
    mockFetch.mockResolvedValue(
      jsonResponse(200, {
        choices: [
          { message: { tool_calls: [{ function: { name: 'now', arguments: '{not json' } }] } },
        ],
      }),
    )

    const [toolUse] = ofType(await chatOnce(), 'tool_use')

    expect(toolUse.name).toBe('now')
    expect(toolUse.input).toEqual({})
    expect(toolUse.id).toMatch(/^call_[0-9a-f-]{36}$/)
  })

  it('yields an error event, not done, for a 2xx body that is not JSON', async () => {
    mockFetch.mockResolvedValue(new Response('<html>captive portal</html>', { status: 200 }))

    const events = await chatOnce()

    expect(events).toEqual([
      {
        type: 'error',
        message: 'AI service error. Please try again.',
        errorKey: 'ai.error.apiError',
      },
    ])
    expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
      bond: 'ai-groq',
      operation: 'chat',
      error: { name: 'GroqResponseInterrupted' },
    })
  })

  it('yields an error event for a 2xx JSON body without choices', async () => {
    mockFetch.mockResolvedValue(jsonResponse(200, { ok: true }))

    const events = await chatOnce()

    expect(events.map((event) => event.type)).toEqual(['error'])
    expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
      bond: 'ai-groq',
      operation: 'chat',
      error: { name: 'GroqInvalidResponse' },
    })
  })

  it('yields an error event for a 2xx body that carries an error object', async () => {
    mockFetch.mockResolvedValue(
      jsonResponse(200, { error: { message: 'over capacity', code: 'capacity_exceeded' } }),
    )

    const events = await chatOnce()

    expect(events).toEqual([
      {
        type: 'error',
        message: 'AI service is temporarily overloaded. Please try again in a moment.',
        errorKey: 'ai.error.apiError',
      },
    ])
    expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
      bond: 'ai-groq',
      operation: 'chat',
      error: { name: 'GroqStreamError' },
      detail: 'capacity_exceeded',
    })
  })
})

describe('chat() — streaming response', () => {
  it('yields text deltas, then done with usage from the final usage chunk', async () => {
    mockFetch.mockResolvedValue(
      sseResponse(
        [
          {
            id: 'chatcmpl-s1',
            model: 'openai/gpt-oss-120b',
            choices: [{ index: 0, delta: { role: 'assistant', content: '' } }],
            x_groq: { id: 'req_stream' },
          },
          { id: 'chatcmpl-s1', choices: [{ index: 0, delta: { content: 'Hel' } }] },
          { id: 'chatcmpl-s1', choices: [{ index: 0, delta: { content: 'lo' } }] },
          { id: 'chatcmpl-s1', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
          {
            id: 'chatcmpl-s1',
            choices: [],
            usage: {
              prompt_tokens: 12,
              completion_tokens: 2,
              prompt_tokens_details: { cached_tokens: 4 },
            },
          },
        ],
        { 'x-request-id': 'req_header' },
      ),
    )

    const events = await chatStream({ requestId: 'req-1' })

    expect(events).toEqual([
      { type: 'keep_alive' },
      { type: 'text', content: 'Hel' },
      { type: 'text', content: 'lo' },
      { type: 'keep_alive' },
      { type: 'keep_alive' },
      { type: 'keep_alive' },
      {
        type: 'done',
        usage: { inputTokens: 8, outputTokens: 2, cacheReadInputTokens: 4 },
        provider: {
          requestId: 'req-1',
          endpoint: 'https://api.groq.com/openai/v1/chat/completions',
          responseId: 'chatcmpl-s1',
          model: 'openai/gpt-oss-120b',
          traceId: 'req_header',
        },
      },
    ])
    expect(trackBondFailure).not.toHaveBeenCalled()
  })

  it("reads usage and the trace id from Groq's x_groq on the last chunk", async () => {
    mockFetch.mockResolvedValue(
      sseResponse([
        { choices: [{ delta: { content: 'Hi' } }] },
        {
          choices: [{ delta: {}, finish_reason: 'stop' }],
          x_groq: {
            id: 'req_last',
            usage: {
              prompt_tokens: 30,
              completion_tokens: 6,
              completion_tokens_details: { reasoning_tokens: 2 },
            },
          },
        },
      ]),
    )

    const [done] = ofType(await chatStream(), 'done')

    expect(done.usage).toEqual({
      inputTokens: 30,
      outputTokens: 6,
      reasoningOutputTokens: 2,
      cacheReadInputTokens: 0,
    })
    expect(done.provider?.traceId).toBe('req_last')
  })

  it('yields reasoning deltas as thinking events', async () => {
    mockFetch.mockResolvedValue(
      sseResponse([
        { choices: [{ delta: { reasoning: 'Count ' } }] },
        { choices: [{ delta: { reasoning: 'letters.' } }] },
        { choices: [{ delta: { content: 'Three.' } }] },
      ]),
    )

    const events = await chatStream()

    expect(events.slice(0, 3)).toEqual([
      { type: 'thinking', content: 'Count ' },
      { type: 'thinking', content: 'letters.' },
      { type: 'text', content: 'Three.' },
    ])
  })

  it('announces a tool call, reports its argument chunks, then yields the whole call', async () => {
    mockFetch.mockResolvedValue(
      sseResponse([
        {
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: 'call_1',
                    type: 'function',
                    function: { name: 'get_weather', arguments: '' },
                  },
                ],
              },
            },
          ],
        },
        {
          choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '{"city":' } }] } }],
        },
        {
          choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"Paris"}' } }] } }],
        },
        { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
      ]),
    )

    const events = await chatStream({ tools: [weatherTool] })

    expect(events.filter((event) => event.type !== 'keep_alive')).toEqual([
      { type: 'tool_use_start', id: 'call_1', name: 'get_weather' },
      { type: 'tool_input_delta', id: 'call_1', chars: 8, text: '{"city":' },
      { type: 'tool_input_delta', id: 'call_1', chars: 8, text: '"Paris"}' },
      { type: 'tool_use', id: 'call_1', name: 'get_weather', input: { city: 'Paris' } },
      expect.objectContaining({ type: 'done' }),
    ])
  })

  it('keeps parallel tool calls apart by index', async () => {
    mockFetch.mockResolvedValue(
      sseResponse([
        {
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: 'call_a',
                    function: { name: 'get_weather', arguments: '{"city":"Paris"}' },
                  },
                  {
                    index: 1,
                    id: 'call_b',
                    function: { name: 'get_weather', arguments: '{"city":' },
                  },
                ],
              },
            },
          ],
        },
        {
          choices: [{ delta: { tool_calls: [{ index: 1, function: { arguments: '"Rome"}' } }] } }],
        },
      ]),
    )

    const events = await chatStream({ tools: [weatherTool] })

    expect(ofType(events, 'tool_use_start').map((event) => event.id)).toEqual(['call_a', 'call_b'])
    expect(ofType(events, 'tool_use')).toEqual([
      { type: 'tool_use', id: 'call_a', name: 'get_weather', input: { city: 'Paris' } },
      { type: 'tool_use', id: 'call_b', name: 'get_weather', input: { city: 'Rome' } },
    ])
  })

  it('mints an id for a streamed tool call that never carried one', async () => {
    mockFetch.mockResolvedValue(
      sseResponse([
        {
          choices: [
            { delta: { tool_calls: [{ index: 0, function: { name: 'now', arguments: '{}' } }] } },
          ],
        },
      ]),
    )

    const events = await chatStream()

    expect(ofType(events, 'tool_use_start')).toEqual([])
    expect(ofType(events, 'tool_use')[0]).toMatchObject({ name: 'now', input: {} })
    expect(ofType(events, 'tool_use')[0].id).toMatch(/^call_[0-9a-f-]{36}$/)
  })

  it('reassembles lines split across reads, CRLF endings and a last line with no newline', async () => {
    mockFetch.mockResolvedValue(
      streamResponse([
        'data: {"choices":[{"delta":{"con',
        'tent":"Hel"}}]}\r\n\r\n',
        ': keep-alive comment\n\n',
        'data:{"choices":[{"delta":{"content":"lo"}}]}\n\ndata: {"choices":[],"usage":{"prompt_tokens":3,',
        '"completion_tokens":2}}',
      ]),
    )

    const events = await chatStream()

    expect(events).toEqual([
      { type: 'keep_alive' },
      { type: 'text', content: 'Hel' },
      { type: 'keep_alive' },
      { type: 'text', content: 'lo' },
      { type: 'keep_alive' },
      expect.objectContaining({
        type: 'done',
        usage: { inputTokens: 3, outputTokens: 2, cacheReadInputTokens: 0 },
      }),
    ])
  })

  it('skips malformed and non-object data lines without failing the stream', async () => {
    mockFetch.mockResolvedValue(
      streamResponse([
        'data: {not json}\n\n',
        'data: "just a string"\n\n',
        'event: ping\n\n',
        'data: {"choices":[{"delta":{"content":"ok"}}]}\n\n',
        'data: [DONE]\n\n',
      ]),
    )

    const events = await chatStream()

    expect(ofType(events, 'text')).toEqual([{ type: 'text', content: 'ok' }])
    expect(events.at(-1)?.type).toBe('done')
    expect(trackBondFailure).not.toHaveBeenCalled()
  })

  it('surfaces a mid-stream error chunk as an error event, with no done, and cancels the body', async () => {
    let cancelled = false
    const encoder = new TextEncoder()
    const pieces = [
      'data: {"choices":[{"delta":{"content":"partial"}}]}\n\n',
      'data: {"error":{"message":"Rate limit reached","type":"tokens","code":"rate_limit_exceeded"}}\n\n',
      'data: {"choices":[{"delta":{"content":"never read"}}]}\n\n',
    ]
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        const piece = pieces.shift()
        if (piece === undefined) controller.close()
        else controller.enqueue(encoder.encode(piece))
      },
      cancel() {
        cancelled = true
      },
    })
    mockFetch.mockResolvedValue(new Response(body, { status: 200 }))

    const events = await chatStream()

    expect(events).toEqual([
      { type: 'text', content: 'partial' },
      {
        type: 'error',
        message: 'AI rate limit exceeded. Please try again shortly.',
        errorKey: 'ai.error.apiError',
      },
    ])
    expect(cancelled).toBe(true)
    expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
      bond: 'ai-groq',
      operation: 'chat',
      error: { name: 'GroqStreamError' },
      detail: 'rate_limit_exceeded',
    })
  })

  it("surfaces Groq's x_groq.error string as an error event", async () => {
    mockFetch.mockResolvedValue(
      sseResponse([
        { choices: [{ delta: { content: 'partial' } }] },
        { choices: [], x_groq: { id: 'req_1', error: 'over capacity' } },
      ]),
    )

    const events = await chatStream()

    expect(events.map((event) => event.type)).toEqual(['text', 'error'])
    expect(events.at(-1)).toMatchObject({
      message: 'AI service is temporarily overloaded. Please try again in a moment.',
    })
    expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
      bond: 'ai-groq',
      operation: 'chat',
      error: { name: 'GroqStreamError' },
    })
  })

  it('yields an error event when a 2xx stream response has no body', async () => {
    mockFetch.mockResolvedValue(new Response(null, { status: 200 }))

    const events = await chatStream()

    expect(events).toEqual([
      {
        type: 'error',
        message: 'No response body from Groq.',
        errorKey: 'ai.error.noResponseBody',
      },
    ])
    expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
      bond: 'ai-groq',
      operation: 'chat',
      error: { name: 'GroqInvalidResponse' },
    })
  })

  it('yields an error event when the body dies mid-stream, keeping what already arrived', async () => {
    const encoder = new TextEncoder()
    let reads = 0
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        reads += 1
        if (reads === 1) {
          controller.enqueue(
            encoder.encode('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n'),
          )
        } else {
          controller.error(new TypeError('terminated'))
        }
      },
    })
    mockFetch.mockResolvedValue(new Response(body, { status: 200 }))

    const events = await chatStream()

    expect(events).toEqual([
      { type: 'text', content: 'partial' },
      {
        type: 'error',
        message: 'AI service error. Please try again.',
        errorKey: 'ai.error.apiError',
      },
    ])
    expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
      bond: 'ai-groq',
      operation: 'chat',
      error: { name: 'GroqResponseInterrupted' },
    })
  })

  it("rethrows the caller's abort mid-stream and records no failure", async () => {
    const controller = new AbortController()
    const abortReason = new Error('user navigated away')
    const encoder = new TextEncoder()
    let reads = 0
    const body = new ReadableStream<Uint8Array>({
      pull(streamController) {
        reads += 1
        if (reads === 1) {
          streamController.enqueue(
            encoder.encode('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n'),
          )
        } else {
          controller.abort(abortReason)
          streamController.error(abortReason)
        }
      },
    })
    mockFetch.mockResolvedValue(new Response(body, { status: 200 }))

    const events: ChatEvent[] = []
    const run = (async () => {
      for await (const event of createProvider().chat({ ...hello, signal: controller.signal })) {
        events.push(event)
      }
    })()

    await expect(run).rejects.toBe(abortReason)
    expect(events).toEqual([{ type: 'text', content: 'partial' }])
    expect(trackBondFailure).not.toHaveBeenCalled()
  })

  it('cancels the body when the consumer stops reading early', async () => {
    let cancelled = false
    const encoder = new TextEncoder()
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"x"}}]}\n\n'))
      },
      cancel() {
        cancelled = true
      },
    })
    mockFetch.mockResolvedValue(new Response(body, { status: 200 }))

    for await (const event of createProvider().chat(hello)) {
      expect(event).toEqual({ type: 'text', content: 'x' })
      break
    }

    expect(cancelled).toBe(true)
  })
})

describe('chat() — rejected requests', () => {
  it('yields a sanitized error event for a 401, records it and reports the detail to the caller', async () => {
    mockFetch.mockResolvedValue(
      errorResponse(401, {
        message: 'Invalid API Key',
        type: 'invalid_request_error',
        code: 'invalid_api_key',
      }),
    )
    const onProviderHttpError = vi.fn()

    const events = await chatOnce({ onProviderHttpError })

    expect(events).toEqual([
      { type: 'error', message: 'AI service configuration error.', errorKey: 'ai.error.apiError' },
    ])
    expect(mockFetch).toHaveBeenCalledTimes(1)
    expect(onProviderHttpError).toHaveBeenCalledExactlyOnceWith(401, 'Invalid API Key')
    expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
      bond: 'ai-groq',
      operation: 'chat',
      error: { name: 'GroqHttp401' },
      detail: 'invalid_api_key',
    })
  })

  it.each([
    [
      400,
      {
        message: 'Please reduce the length of the messages or completion.',
        code: 'context_length_exceeded',
      },
      "Conversation too long for the model's context window.",
    ],
    [
      400,
      { message: "'temperature' must be at most 2", type: 'invalid_request_error' },
      'AI request was invalid — check the model and request parameters.',
    ],
    [
      404,
      { message: 'The model `nope` does not exist', code: 'model_not_found' },
      'AI request was invalid — check the model and request parameters.',
    ],
    [
      413,
      { message: 'Request too large for model', code: 'rate_limit_exceeded' },
      "Conversation too long for the model's context window.",
    ],
    [500, { message: 'Internal server error' }, 'AI service error. Please try again.'],
    [
      502,
      { message: 'Bad gateway' },
      'AI service is temporarily overloaded. Please try again in a moment.',
    ],
  ])('maps a %i to its own client message without retrying', async (status, error, expected) => {
    mockFetch.mockResolvedValue(errorResponse(status, error))

    const events = await chatStream()

    expect(events).toEqual([{ type: 'error', message: expected, errorKey: 'ai.error.apiError' }])
    expect(mockFetch).toHaveBeenCalledTimes(1)
    expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        bond: 'ai-groq',
        operation: 'chat',
        error: { name: `GroqHttp${status}` },
      }),
    )
  })

  it("never puts Groq's own error text in the event", async () => {
    mockFetch.mockResolvedValue(
      errorResponse(403, {
        message: 'Organization org_01abc is restricted',
        type: 'permissions_error',
      }),
    )

    const [event] = ofType(await chatOnce(), 'error')

    expect(event.message).toBe('AI service configuration error.')
    expect(JSON.stringify(event)).not.toContain('org_01abc')
  })

  it('reports HTTP status alone to onProviderHttpError when the body carried no message', async () => {
    mockFetch.mockResolvedValue(new Response('<html>bad gateway</html>', { status: 502 }))
    const onProviderHttpError = vi.fn()

    await chatOnce({ onProviderHttpError })

    expect(onProviderHttpError).toHaveBeenCalledExactlyOnceWith(502, 'HTTP 502')
  })

  it('survives an onProviderHttpError callback that throws', async () => {
    mockFetch.mockResolvedValue(errorResponse(500, { message: 'boom' }))

    const events = await chatOnce({
      onProviderHttpError: () => {
        throw new Error('callback bug')
      },
    })

    expect(events.map((event) => event.type)).toEqual(['error'])
  })
})

describe('chat() — rate limits and retries', () => {
  /**
   * Run a chat under fake timers, letting every retry wait elapse.
   *
   * @param params - Chat parameters merged over the default conversation.
   * @param config - Provider configuration.
   * @returns The events.
   */
  async function chatThroughRetries(
    params: Partial<ChatParams> = {},
    config?: GroqConfig,
  ): Promise<ChatEvent[]> {
    vi.useFakeTimers()
    vi.spyOn(Math, 'random').mockReturnValue(0)
    const events = chatOnce(params, config)
    await vi.runAllTimersAsync()
    return events
  }

  const rateLimited = (headers: Record<string, string> = {}): Response =>
    errorResponse(
      429,
      { message: 'Rate limit reached for model', type: 'tokens', code: 'rate_limit_exceeded' },
      headers,
    )

  it('waits the retry-after Groq names, sends the request again and succeeds', async () => {
    mockFetch
      .mockResolvedValueOnce(rateLimited({ 'retry-after': '2' }))
      .mockResolvedValueOnce(jsonResponse(200, completion('Recovered')))
    const onRateLimit = vi.fn<(event: AiRateLimitEvent) => void>()
    const onProviderWait = vi.fn<(event: AiRateLimitEvent) => void>()

    const events = await chatThroughRetries({ onProviderWait }, { onRateLimit })

    expect(mockFetch).toHaveBeenCalledTimes(2)
    expect(events.map((event) => event.type)).toEqual(['text', 'done'])
    const expected: AiRateLimitEvent = {
      provider: 'groq',
      model: 'openai/gpt-oss-120b',
      status: 429,
      attempt: 1,
      willRetry: true,
      retryInMs: 2000,
      retryAfterSeconds: 2,
      upstreamError: { type: 'rate_limit_exceeded', message: 'Rate limit reached for model' },
    }
    expect(onRateLimit).toHaveBeenCalledExactlyOnceWith(expected)
    expect(onProviderWait).toHaveBeenCalledExactlyOnceWith(expected)
    // The same request id is sent on every attempt.
    expect(sentRequest(1).headers.get('x-mol-request-id')).toBe(
      sentRequest(0).headers.get('x-mol-request-id'),
    )
    // The rejected attempt is recorded even though the retry recovered.
    expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
      bond: 'ai-groq',
      operation: 'chat',
      error: { name: 'GroqHttp429' },
      detail: 'rate_limit_exceeded',
    })
  })

  it('backs off exponentially when Groq names no retry-after, then gives up after 3 retries', async () => {
    mockFetch.mockImplementation(async () => rateLimited())
    const onRateLimit = vi.fn<(event: AiRateLimitEvent) => void>()
    const onProviderWait = vi.fn<(event: AiRateLimitEvent) => void>()

    const events = await chatThroughRetries({ onProviderWait }, { onRateLimit })

    expect(mockFetch).toHaveBeenCalledTimes(4)
    expect(events).toEqual([
      {
        type: 'error',
        message: 'AI rate limit exceeded. Please try again shortly.',
        errorKey: 'ai.error.apiError',
      },
    ])
    expect(
      onRateLimit.mock.calls.map(([event]) => [event.attempt, event.willRetry, event.retryInMs]),
    ).toEqual([
      [1, true, 1000],
      [2, true, 2000],
      [3, true, 4000],
      [4, false, 0],
    ])
    expect(onRateLimit.mock.calls[0][0]).not.toHaveProperty('retryAfterSeconds')
    // Told only about the waits, not the final rejection.
    expect(onProviderWait).toHaveBeenCalledTimes(3)
  })

  it('adds jitter under 500ms to each wait', async () => {
    mockFetch
      .mockResolvedValueOnce(rateLimited({ 'retry-after': '1' }))
      .mockResolvedValueOnce(jsonResponse(200, completion()))
    const onRateLimit = vi.fn<(event: AiRateLimitEvent) => void>()
    vi.useFakeTimers()
    vi.spyOn(Math, 'random').mockReturnValue(0.999)

    const events = chatOnce({}, { onRateLimit })
    await vi.runAllTimersAsync()
    await events

    expect(onRateLimit.mock.calls[0][0].retryInMs).toBe(1499)
  })

  it.each([
    [498, { message: 'Flex tier is at capacity', code: 'capacity_exceeded' }],
    [503, { message: 'Service unavailable', type: 'service_unavailable' }],
  ])('retries a %i', async (status, error) => {
    mockFetch
      .mockResolvedValueOnce(errorResponse(status, error))
      .mockResolvedValueOnce(jsonResponse(200, completion()))

    const events = await chatThroughRetries()

    expect(mockFetch).toHaveBeenCalledTimes(2)
    expect(events.map((event) => event.type)).toEqual(['text', 'done'])
  })

  it('answers an overloaded service with its own message once retries run out', async () => {
    mockFetch.mockImplementation(async () =>
      errorResponse(503, { message: 'Service unavailable', type: 'service_unavailable' }),
    )

    const events = await chatThroughRetries({}, { maxRetries: 1 })

    expect(mockFetch).toHaveBeenCalledTimes(2)
    expect(events).toEqual([
      {
        type: 'error',
        message: 'AI service is temporarily overloaded. Please try again in a moment.',
        errorKey: 'ai.error.apiError',
      },
    ])
  })

  it('fails at once when retry-after is longer than it will wait (a daily limit)', async () => {
    mockFetch.mockImplementation(async () => rateLimited({ 'retry-after': '3600' }))
    const onRateLimit = vi.fn<(event: AiRateLimitEvent) => void>()
    const onProviderWait = vi.fn()
    const onProviderHttpError = vi.fn()

    const events = await chatOnce({ onProviderWait, onProviderHttpError }, { onRateLimit })

    expect(mockFetch).toHaveBeenCalledTimes(1)
    expect(events).toEqual([
      {
        type: 'error',
        message: 'AI rate limit exceeded. Please try again shortly.',
        errorKey: 'ai.error.apiError',
      },
    ])
    expect(onRateLimit).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ willRetry: false, retryInMs: 0, retryAfterSeconds: 3600 }),
    )
    expect(onProviderWait).not.toHaveBeenCalled()
    expect(onProviderHttpError).toHaveBeenCalledExactlyOnceWith(429, 'Rate limit reached for model')
  })

  it('does not retry at all with maxRetries: 0', async () => {
    mockFetch.mockImplementation(async () => rateLimited({ 'retry-after': '1' }))

    const events = await chatOnce({}, { maxRetries: 0 })

    expect(mockFetch).toHaveBeenCalledTimes(1)
    expect(events.map((event) => event.type)).toEqual(['error'])
  })

  it('reports a rejection with no error body without an upstreamError', async () => {
    mockFetch.mockResolvedValue(new Response('', { status: 429 }))
    const onRateLimit = vi.fn<(event: AiRateLimitEvent) => void>()

    await chatOnce({}, { onRateLimit, maxRetries: 0 })

    expect(onRateLimit).toHaveBeenCalledExactlyOnceWith({
      provider: 'groq',
      model: 'openai/gpt-oss-120b',
      status: 429,
      attempt: 1,
      willRetry: false,
      retryInMs: 0,
    })
  })

  it('survives rate-limit callbacks that throw', async () => {
    mockFetch
      .mockResolvedValueOnce(rateLimited({ 'retry-after': '1' }))
      .mockResolvedValueOnce(jsonResponse(200, completion()))
    const throwing = (): void => {
      throw new Error('callback bug')
    }

    const events = await chatThroughRetries({ onProviderWait: throwing }, { onRateLimit: throwing })

    expect(events.map((event) => event.type)).toEqual(['text', 'done'])
  })

  it("rethrows the caller's own abort reason when it lands during a retry wait", async () => {
    mockFetch.mockImplementation(async () => rateLimited({ 'retry-after': '30' }))
    const controller = new AbortController()
    const reason = new Error('user navigated away')

    const run = chatOnce({
      signal: controller.signal,
      onProviderWait: () => queueMicrotask(() => controller.abort(reason)),
    })

    await expect(run).rejects.toBe(reason)
    expect(mockFetch).toHaveBeenCalledTimes(1)
  })

  it("answers with the rejection when the bond's own deadline passes during a retry wait", async () => {
    mockFetch.mockImplementation(async () => rateLimited({ 'retry-after': '30' }))

    const events = await chatOnce({}, { timeoutMs: 20 })

    expect(mockFetch).toHaveBeenCalledTimes(1)
    expect(events).toEqual([
      {
        type: 'error',
        message: 'AI rate limit exceeded. Please try again shortly.',
        errorKey: 'ai.error.apiError',
      },
    ])
  })
})

describe('chat() — network failures', () => {
  it('yields the sanitized error event and records the failure when no response arrives', async () => {
    mockFetch.mockRejectedValue(new TypeError('fetch failed'))

    const events = await chatStream()

    expect(events).toEqual([
      {
        type: 'error',
        message: 'AI service error. Please try again.',
        errorKey: 'ai.error.apiError',
      },
    ])
    expect(mockFetch).toHaveBeenCalledTimes(1)
    expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
      bond: 'ai-groq',
      operation: 'chat',
      error: { name: 'GroqNetworkError' },
    })
  })

  it("answers the bond's own deadline with the error event and records a timeout", async () => {
    mockFetch.mockImplementation(
      (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason))
        }),
    )

    const events = await chatStream({}, { timeoutMs: 10 })

    expect(events.map((event) => event.type)).toEqual(['error'])
    expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
      bond: 'ai-groq',
      operation: 'chat',
      error: { name: 'GroqTimeout' },
    })
  })

  it("rethrows the caller's abort before a response arrives and records no failure", async () => {
    const controller = new AbortController()
    const reason = new Error('user navigated away')
    mockFetch.mockImplementation(async () => {
      controller.abort(reason)
      throw reason
    })

    await expect(chatStream({ signal: controller.signal })).rejects.toBe(reason)
    expect(trackBondFailure).not.toHaveBeenCalled()
  })
})
