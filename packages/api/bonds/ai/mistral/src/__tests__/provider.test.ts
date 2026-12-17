/**
 * Tests for the Mistral chat provider: its configuration, the exact request it
 * sends, and how it reads a whole (non-streaming) completion.
 *
 * @module
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { AITool, ChatParams } from '@molecule/api-ai'
import { trackBondFailure } from '@molecule/api-analytics'

import { MISTRAL_DEFAULT_BASE_URL, MISTRAL_DEFAULT_MODEL } from '../constants.js'
import { createProvider, MistralAIProvider, provider } from '../provider.js'
import {
  chunkLine,
  collect,
  completion,
  FINAL_CHUNK,
  jsonResponse,
  requestOf,
  snapshotEnv,
  sseResponse,
} from './helpers.js'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

const mockFetch = vi.fn<(input: string | URL | Request, init?: RequestInit) => Promise<Response>>()
let restoreEnv: () => void

/** A minimal non-streaming request. */
const ASK: ChatParams = { messages: [{ role: 'user', content: 'Hello' }], stream: false }

const WEATHER: AITool = {
  name: 'get_weather',
  description: 'Look up the weather in a city',
  parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
  execute: async () => 'sunny',
}

/**
 * Sends one non-streaming request and returns the JSON body the bond posted.
 * @param params - Chat parameters merged over the minimal request.
 * @returns The request body.
 */
async function bodyFor(params: Partial<ChatParams>): Promise<Record<string, unknown>> {
  mockFetch.mockResolvedValue(jsonResponse(200, completion({ content: 'ok' })))
  await collect(createProvider().chat({ ...ASK, ...params }))
  return requestOf(mockFetch, mockFetch.mock.calls.length - 1).body
}

beforeEach(() => {
  vi.resetAllMocks()
  vi.stubGlobal('fetch', mockFetch)
  restoreEnv = snapshotEnv()
  process.env.MISTRAL_API_KEY = 'env-key'
  delete process.env.MISTRAL_MODEL
  delete process.env.MISTRAL_BASE_URL
  process.env.LOG_LEVEL = 'silent'
})

afterEach(() => {
  vi.unstubAllGlobals()
  restoreEnv()
})

describe('provider export', () => {
  it('exports a ready AIProvider named mistral', () => {
    expect(provider).toBeInstanceOf(MistralAIProvider)
    expect(provider.name).toBe('mistral')
    expect(typeof provider.chat).toBe('function')
  })

  it('createProvider returns a MistralAIProvider', () => {
    const created = createProvider({ apiKey: 'k' })
    expect(created).toBeInstanceOf(MistralAIProvider)
    expect(created.name).toBe('mistral')
  })

  it('can be created with no key set — nothing is read until chat()', () => {
    delete process.env.MISTRAL_API_KEY
    expect(() => createProvider()).not.toThrow()
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('the exported provider sends requests with the environment key', async () => {
    mockFetch.mockResolvedValue(jsonResponse(200, completion({ content: 'ok' })))
    await collect(provider.chat(ASK))
    expect(requestOf(mockFetch).headers.get('authorization')).toBe('Bearer env-key')
  })
})

describe('configuration', () => {
  it('throws the tagged config error when MISTRAL_API_KEY is missing, without calling Mistral', async () => {
    delete process.env.MISTRAL_API_KEY

    await expect(collect(createProvider().chat(ASK))).rejects.toMatchObject({
      statusCode: 503,
      errorKey: 'config.notConfigured',
      message: expect.stringContaining('MISTRAL_API_KEY is not set — Mistral AI chat is disabled.'),
    })
    expect(mockFetch).not.toHaveBeenCalled()
    expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
      bond: 'ai-mistral',
      operation: 'chat',
      error: { name: 'MistralNotConfigured' },
    })
  })

  it('names where to get the key, from the registered secret definition', async () => {
    delete process.env.MISTRAL_API_KEY
    await expect(collect(createProvider().chat(ASK))).rejects.toThrow(
      'Get it at https://console.mistral.ai/api-keys',
    )
  })

  it('treats an empty key as missing', async () => {
    process.env.MISTRAL_API_KEY = ''
    await expect(collect(createProvider().chat(ASK))).rejects.toThrow('MISTRAL_API_KEY')
  })

  it('reads the key on each call, not when the provider is created', async () => {
    delete process.env.MISTRAL_API_KEY
    const created = createProvider()
    process.env.MISTRAL_API_KEY = 'late-key'
    mockFetch.mockImplementation(async () => jsonResponse(200, completion({ content: 'ok' })))

    await collect(created.chat(ASK))
    expect(requestOf(mockFetch, 0).headers.get('authorization')).toBe('Bearer late-key')

    process.env.MISTRAL_API_KEY = 'rotated-key'
    await collect(created.chat(ASK))
    expect(requestOf(mockFetch, 1).headers.get('authorization')).toBe('Bearer rotated-key')
  })

  it('config.apiKey wins over the environment', async () => {
    mockFetch.mockResolvedValue(jsonResponse(200, completion({ content: 'ok' })))
    await collect(createProvider({ apiKey: 'config-key' }).chat(ASK))
    expect(requestOf(mockFetch).headers.get('authorization')).toBe('Bearer config-key')
  })

  it('uses the exported default base URL', async () => {
    expect(MISTRAL_DEFAULT_BASE_URL).toBe('https://api.mistral.ai/v1')
    mockFetch.mockResolvedValue(jsonResponse(200, completion({ content: 'ok' })))
    await collect(createProvider().chat(ASK))
    expect(requestOf(mockFetch).url).toBe('https://api.mistral.ai/v1/chat/completions')
  })

  it('honours MISTRAL_BASE_URL, read on each call, trimming trailing slashes', async () => {
    const created = createProvider()
    process.env.MISTRAL_BASE_URL = 'https://gateway.test/mistral/v1//'
    mockFetch.mockResolvedValue(jsonResponse(200, completion({ content: 'ok' })))
    await collect(created.chat(ASK))
    expect(requestOf(mockFetch).url).toBe('https://gateway.test/mistral/v1/chat/completions')
  })

  it('config.baseUrl wins over MISTRAL_BASE_URL', async () => {
    process.env.MISTRAL_BASE_URL = 'https://env.test/v1'
    mockFetch.mockResolvedValue(jsonResponse(200, completion({ content: 'ok' })))
    await collect(createProvider({ baseUrl: 'https://config.test/v1' }).chat(ASK))
    expect(requestOf(mockFetch).url).toBe('https://config.test/v1/chat/completions')
  })

  it('picks the model: call, then config, then MISTRAL_MODEL, then the default', async () => {
    expect(MISTRAL_DEFAULT_MODEL).toBe('mistral-large-4')
    mockFetch.mockImplementation(async () => jsonResponse(200, completion({ content: 'ok' })))

    await collect(createProvider().chat(ASK))
    expect(requestOf(mockFetch, 0).body.model).toBe('mistral-large-4')

    process.env.MISTRAL_MODEL = 'mistral-small-latest'
    await collect(createProvider().chat(ASK))
    expect(requestOf(mockFetch, 1).body.model).toBe('mistral-small-latest')

    await collect(createProvider({ defaultModel: 'mistral-large-latest' }).chat(ASK))
    expect(requestOf(mockFetch, 2).body.model).toBe('mistral-large-latest')

    await collect(
      createProvider({ defaultModel: 'mistral-large-latest' }).chat({
        ...ASK,
        model: 'codestral-latest',
      }),
    )
    expect(requestOf(mockFetch, 3).body.model).toBe('codestral-latest')
  })

  it('picks max_tokens: call, then config, then 4096', async () => {
    mockFetch.mockImplementation(async () => jsonResponse(200, completion({ content: 'ok' })))

    await collect(createProvider().chat(ASK))
    expect(requestOf(mockFetch, 0).body.max_tokens).toBe(4096)

    await collect(createProvider({ maxTokens: 900 }).chat(ASK))
    expect(requestOf(mockFetch, 1).body.max_tokens).toBe(900)

    await collect(createProvider({ maxTokens: 900 }).chat({ ...ASK, maxTokens: 64 }))
    expect(requestOf(mockFetch, 2).body.max_tokens).toBe(64)
  })
})

describe('chat() — request', () => {
  it('POSTs the exact URL, headers and body', async () => {
    mockFetch.mockResolvedValue(jsonResponse(200, completion({ content: 'Bonjour' })))

    await collect(createProvider().chat({ ...ASK, requestId: 'req-123' }))

    expect(mockFetch).toHaveBeenCalledTimes(1)
    const sent = requestOf(mockFetch)
    expect(sent.url).toBe('https://api.mistral.ai/v1/chat/completions')
    expect(sent.init.method).toBe('POST')
    expect(sent.init.redirect).toBe('error')
    expect(sent.init.signal).toBeInstanceOf(AbortSignal)
    expect(Object.fromEntries(sent.headers)).toEqual({
      accept: 'application/json',
      authorization: 'Bearer env-key',
      'content-type': 'application/json',
      'x-mol-request-id': 'req-123',
    })
    expect(sent.body).toEqual({
      model: 'mistral-large-4',
      messages: [{ role: 'user', content: 'Hello' }],
      max_tokens: 4096,
      stream: false,
    })
  })

  it('streams by default, asking for an event stream and sending no OpenAI-only fields', async () => {
    mockFetch.mockResolvedValue(
      sseResponse([chunkLine({ content: 'hi' }), FINAL_CHUNK, 'data: [DONE]']),
    )

    await collect(createProvider().chat({ messages: [{ role: 'user', content: 'Hello' }] }))

    const sent = requestOf(mockFetch)
    expect(sent.headers.get('accept')).toBe('text/event-stream')
    expect(sent.body).toEqual({
      model: 'mistral-large-4',
      messages: [{ role: 'user', content: 'Hello' }],
      max_tokens: 4096,
      stream: true,
    })
  })

  it('mints a request id when the caller passes none, and reports it back', async () => {
    mockFetch.mockResolvedValue(jsonResponse(200, completion({ content: 'ok' })))
    const events = await collect(createProvider().chat(ASK))

    const sentId = requestOf(mockFetch).headers.get('x-mol-request-id')
    expect(sentId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
    expect(events.at(-1)).toMatchObject({ type: 'done', provider: { requestId: sentId } })
  })

  it('passes the caller abort signal to fetch', async () => {
    const controller = new AbortController()
    mockFetch.mockResolvedValue(jsonResponse(200, completion({ content: 'ok' })))
    await collect(createProvider().chat({ ...ASK, signal: controller.signal }))
    expect(requestOf(mockFetch).init.signal).toBe(controller.signal)
  })

  it('sends the system prompt as a leading system message', async () => {
    const body = await bodyFor({ system: 'You are a teapot.' })
    expect(body.messages).toEqual([
      { role: 'system', content: 'You are a teapot.' },
      { role: 'user', content: 'Hello' },
    ])
  })

  it('sends temperature, clamped to the 0–1.5 range Mistral accepts', async () => {
    expect((await bodyFor({ temperature: 0.3 })).temperature).toBe(0.3)
    expect((await bodyFor({ temperature: 0 })).temperature).toBe(0)
    expect((await bodyFor({ temperature: 2 })).temperature).toBe(1.5)
    expect((await bodyFor({ temperature: -1 })).temperature).toBe(0)
  })

  it('omits temperature when the caller sets none', async () => {
    expect(await bodyFor({})).not.toHaveProperty('temperature')
  })

  it('sends thinking.effort as reasoning_effort, and nothing without it', async () => {
    const withEffort = await bodyFor({
      thinking: { type: 'enabled', budgetTokens: 2048, effort: 'high' },
    })
    expect(withEffort.reasoning_effort).toBe('high')

    const budgetOnly = await bodyFor({ thinking: { type: 'enabled', budgetTokens: 2048 } })
    expect(budgetOnly).not.toHaveProperty('reasoning_effort')
  })

  it('requests priority capacity for speed fast, and no tier for standard', async () => {
    expect((await bodyFor({ speed: 'fast' })).service_tier).toBe('priority')
    expect(await bodyFor({ speed: 'standard' })).not.toHaveProperty('service_tier')
  })

  it('sends stop sequences, dropping empty ones', async () => {
    expect((await bodyFor({ stop: ['END', '', '###'] })).stop).toEqual(['END', '###'])
    expect(await bodyFor({ stop: [''] })).not.toHaveProperty('stop')
    expect(await bodyFor({})).not.toHaveProperty('stop')
  })

  it('sends tools as Mistral function tools, without tool_choice by default', async () => {
    const body = await bodyFor({ tools: [WEATHER] })
    expect(body.tools).toEqual([
      {
        type: 'function',
        function: {
          name: 'get_weather',
          description: 'Look up the weather in a city',
          parameters: {
            type: 'object',
            properties: { city: { type: 'string' } },
            required: ['city'],
          },
        },
      },
    ])
    expect(body).not.toHaveProperty('tool_choice')
  })

  it('maps toolChoice: required → any, auto → auto, a named tool → that function', async () => {
    expect((await bodyFor({ tools: [WEATHER], toolChoice: 'required' })).tool_choice).toBe('any')
    expect((await bodyFor({ tools: [WEATHER], toolChoice: 'auto' })).tool_choice).toBe('auto')
    expect(
      (await bodyFor({ tools: [WEATHER], toolChoice: { type: 'tool', name: 'get_weather' } }))
        .tool_choice,
    ).toEqual({ type: 'function', function: { name: 'get_weather' } })
  })

  it('sends neither tools nor tool_choice when there are no tools', async () => {
    const body = await bodyFor({ tools: [], toolChoice: 'required' })
    expect(body).not.toHaveProperty('tools')
    expect(body).not.toHaveProperty('tool_choice')
  })

  it('merges extraBody as a base that the structural fields override', async () => {
    const body = await bodyFor({
      extraBody: {
        top_p: 0.9,
        random_seed: 7,
        response_format: { type: 'json_object' },
        model: 'hijacked',
        messages: [],
        max_tokens: 1,
        stream: true,
      },
    })
    expect(body).toEqual({
      top_p: 0.9,
      random_seed: 7,
      response_format: { type: 'json_object' },
      model: 'mistral-large-4',
      messages: [{ role: 'user', content: 'Hello' }],
      max_tokens: 4096,
      stream: false,
    })
  })

  it('maps model ids through config.modelMap when configured', async () => {
    mockFetch.mockResolvedValue(jsonResponse(200, completion({ content: 'ok' })))
    await collect(
      createProvider({ modelMap: { 'glm-5.4': 'zai-glm-5-4' } }).chat({
        ...ASK,
        model: 'glm-5.4',
      }),
    )
    expect(requestOf(mockFetch).body.model).toBe('zai-glm-5-4')
  })

  it('derives a stable opaque prompt_cache_key when cacheControl is set, and honors extraBody override', async () => {
    const turn1 = await bodyFor({
      system: 'Be helpful.',
      messages: [{ role: 'user', content: 'First prompt' }],
      cacheControl: { type: 'ephemeral' },
    })
    const turn2 = await bodyFor({
      system: 'Be helpful.',
      messages: [
        { role: 'user', content: 'First prompt' },
        { role: 'assistant', content: 'Reply' },
        { role: 'user', content: 'Follow-up' },
      ],
      cacheControl: { type: 'ephemeral' },
    })
    expect(turn1.prompt_cache_key).toMatch(/^mol-[0-9a-f]{32}$/)
    expect(turn2.prompt_cache_key).toBe(turn1.prompt_cache_key)

    const overridden = await bodyFor({
      cacheControl: { type: 'ephemeral' },
      extraBody: { prompt_cache_key: 'custom-session-1' },
    })
    expect(overridden.prompt_cache_key).toBe('custom-session-1')
  })

  it('does not send the fields Mistral has no parameter for', async () => {
    const body = await bodyFor({
      endUserId: 'user-hash-1',
      serverTools: [{ type: 'web_search', name: 'web_search' }],
    })
    expect(Object.keys(body).sort()).toEqual(['max_tokens', 'messages', 'model', 'stream'])
  })
})

describe('chat() — non-streaming response', () => {
  it('yields the text, then done with usage and the call identity', async () => {
    mockFetch.mockResolvedValue(
      jsonResponse(200, completion({ content: 'Bonjour' }), {
        'mistral-correlation-id': 'trace-9',
      }),
    )

    const events = await collect(createProvider().chat({ ...ASK, requestId: 'req-1' }))

    expect(events).toEqual([
      { type: 'text', content: 'Bonjour' },
      {
        type: 'done',
        usage: { inputTokens: 10, outputTokens: 5, cacheReadInputTokens: 0 },
        provider: {
          requestId: 'req-1',
          endpoint: 'https://api.mistral.ai/v1/chat/completions',
          responseId: 'cmpl-1',
          model: 'mistral-medium-2508',
          traceId: 'trace-9',
        },
      },
    ])
    expect(trackBondFailure).not.toHaveBeenCalled()
  })

  it('falls back to other request-id headers for the trace id, and omits it when there is none', async () => {
    mockFetch.mockResolvedValueOnce(
      jsonResponse(200, completion({ content: 'a' }), { 'x-kong-request-id': 'kong-1' }),
    )
    const viaKong = await collect(createProvider().chat(ASK))
    expect(viaKong.at(-1)).toMatchObject({ provider: { traceId: 'kong-1' } })

    mockFetch.mockResolvedValueOnce(jsonResponse(200, completion({ content: 'a' })))
    const none = await collect(createProvider().chat(ASK))
    expect(none.at(-1)).toMatchObject({ type: 'done', provider: { responseId: 'cmpl-1' } })
    expect(none.at(-1)).not.toHaveProperty('provider.traceId')
  })

  it('reads content sent as chunks: thinking becomes thinking events, text becomes text', async () => {
    mockFetch.mockResolvedValue(
      jsonResponse(
        200,
        completion({
          content: [
            {
              type: 'thinking',
              thinking: [
                { type: 'text', text: 'Let me ' },
                { type: 'text', text: 'think.' },
              ],
            },
            { type: 'text', text: 'The answer is 4.' },
            { type: 'reference', reference_ids: [1] },
          ],
        }),
      ),
    )

    const events = await collect(createProvider().chat(ASK))

    expect(events.slice(0, 2)).toEqual([
      { type: 'thinking', content: 'Let me think.' },
      { type: 'text', content: 'The answer is 4.' },
    ])
    expect(events).toHaveLength(3)
  })

  it('yields no text event for empty or null content', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse(200, completion({ content: '' })))
    expect((await collect(createProvider().chat(ASK))).map((e) => e.type)).toEqual(['done'])

    mockFetch.mockResolvedValueOnce(jsonResponse(200, completion({ content: null })))
    expect((await collect(createProvider().chat(ASK))).map((e) => e.type)).toEqual(['done'])
  })

  it('yields tool calls, whether arguments arrive as a JSON string or an object', async () => {
    mockFetch.mockResolvedValue(
      jsonResponse(
        200,
        completion(
          {
            content: '',
            tool_calls: [
              {
                id: 'aB3dE6gH9',
                type: 'function',
                function: { name: 'get_weather', arguments: '{"city":"Paris"}' },
              },
              { id: 'Zz9Yy8Xx7', function: { name: 'get_time', arguments: { zone: 'CET' } } },
            ],
          },
          {},
          'tool_calls',
        ),
      ),
    )

    const events = await collect(createProvider().chat({ ...ASK, tools: [WEATHER] }))

    expect(events.slice(0, 2)).toEqual([
      { type: 'tool_use', id: 'aB3dE6gH9', name: 'get_weather', input: { city: 'Paris' } },
      { type: 'tool_use', id: 'Zz9Yy8Xx7', name: 'get_time', input: { zone: 'CET' } },
    ])
    expect(events.at(-1)?.type).toBe('done')
  })

  it('falls back to an empty input for missing or malformed tool arguments', async () => {
    mockFetch.mockResolvedValue(
      jsonResponse(
        200,
        completion({
          tool_calls: [
            { id: 'aaaaaaaa1', function: { name: 'a', arguments: '{not json' } },
            { id: 'aaaaaaaa2', function: { name: 'b', arguments: '' } },
            { id: 'aaaaaaaa3', function: { name: 'c' } },
          ],
        }),
      ),
    )

    const events = await collect(createProvider().chat(ASK))

    expect(events.filter((e) => e.type === 'tool_use').map((e) => e.input)).toEqual([{}, {}, {}])
  })

  it('mints a distinct id for each tool call Mistral returns without one', async () => {
    mockFetch.mockResolvedValue(
      jsonResponse(
        200,
        completion({
          tool_calls: [
            { function: { name: 'a', arguments: '{}' } },
            { id: 'null', function: { name: 'b', arguments: '{}' } },
          ],
        }),
      ),
    )

    const calls = (await collect(createProvider().chat(ASK))).filter((e) => e.type === 'tool_use')

    expect(calls).toHaveLength(2)
    expect(calls[0].id).toMatch(/^[a-zA-Z0-9]{9}$/)
    expect(calls[1].id).toMatch(/^[a-zA-Z0-9]{9}$/)
    expect(calls[0].id).not.toBe(calls[1].id)
  })

  it('reports cached prompt tokens separately from uncached input', async () => {
    mockFetch.mockResolvedValue(
      jsonResponse(
        200,
        completion(
          { content: 'ok' },
          {
            usage: {
              prompt_tokens: 100,
              completion_tokens: 20,
              total_tokens: 120,
              prompt_tokens_details: { cached_tokens: 64 },
            },
          },
        ),
      ),
    )

    const events = await collect(createProvider().chat(ASK))

    expect(events.at(-1)).toMatchObject({
      type: 'done',
      usage: { inputTokens: 36, outputTokens: 20, cacheReadInputTokens: 64 },
    })
  })

  it('reports the tier that served the request as usage.speed', async () => {
    const usageWith = (tier: string): Record<string, unknown> => ({
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2, service_tier: tier },
    })

    mockFetch.mockResolvedValueOnce(
      jsonResponse(200, completion({ content: 'ok' }, usageWith('priority'))),
    )
    expect((await collect(createProvider().chat(ASK))).at(-1)).toMatchObject({
      usage: { speed: 'fast' },
    })

    mockFetch.mockResolvedValueOnce(
      jsonResponse(200, completion({ content: 'ok' }, usageWith('standard'))),
    )
    expect((await collect(createProvider().chat(ASK))).at(-1)).toMatchObject({
      usage: { speed: 'standard' },
    })

    mockFetch.mockResolvedValueOnce(jsonResponse(200, completion({ content: 'ok' })))
    const untiered = (await collect(createProvider().chat(ASK))).at(-1)
    expect(untiered).toMatchObject({ type: 'done', usage: { outputTokens: 5 } })
    expect(untiered).not.toHaveProperty('usage.speed')
  })

  it('reports zero usage when the completion carries none', async () => {
    mockFetch.mockResolvedValue(
      jsonResponse(200, completion({ content: 'ok' }, { usage: undefined })),
    )
    expect((await collect(createProvider().chat(ASK))).at(-1)).toMatchObject({
      type: 'done',
      usage: { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0 },
    })
  })
})
