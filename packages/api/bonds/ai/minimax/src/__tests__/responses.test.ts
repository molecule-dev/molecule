vi.mock('@molecule/api-i18n', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  t: vi.fn((_key: string, _values?: unknown, options?: { defaultValue?: string }) => {
    return options?.defaultValue ?? _key
  }),
}))

const { loggerMocks } = vi.hoisted(() => ({
  loggerMocks: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}))

vi.mock('@molecule/api-bond', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getLogger: () => loggerMocks,
}))

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { ChatEvent, ChatParams } from '@molecule/api-ai'

import { createProvider } from '../provider.js'
import { formatResponsesInput, parseResponsesNonStreaming, responsesUsage } from '../responses.js'

/**
 * Build a mock `Response` that yields the supplied JSON.
 */
function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

/**
 * Build a mock SSE `Response` from Responses API events (shapes captured from
 * the live api.minimax.io /v1/responses, 2026-12-06).
 */
function sseResponse(events: unknown[]): Response {
  const encoder = new TextEncoder()
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const e of events) {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(e)}\n\n`))
      }
      controller.close()
    },
  })
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

/**
 * Run one chat() call and collect its events.
 */
async function run(params: Partial<ChatParams>, config = {}): Promise<ChatEvent[]> {
  const provider = createProvider({ apiKey: 'k', ...config })
  const events: ChatEvent[] = []
  for await (const e of provider.chat({ messages: [{ role: 'user', content: 'hi' }], ...params })) {
    events.push(e)
  }
  return events
}

/**
 * The JSON body of the first fetch call.
 */
function sentBody(): Record<string, unknown> {
  const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
  return JSON.parse((fetch.mock.calls[0][1] as RequestInit).body as string)
}

/**
 * The URL of the first fetch call.
 */
function sentUrl(): string {
  const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
  return fetch.mock.calls[0][0] as string
}

const WEB_SEARCH_SERVER_TOOL = { type: 'web_search', name: 'web_search' }

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn())
})

afterEach(() => {
  vi.unstubAllGlobals()
})

// ---------------------------------------------------------------------------
// Path decision: server tools + official host → /v1/responses; everything
// else keeps the existing /v1/chat/completions request byte for byte.
// ---------------------------------------------------------------------------
describe('path decision', () => {
  it('server tool + official host → POST {baseUrl}/v1/responses', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(jsonResponse(200, { output: [], usage: {} }))
    await run({ stream: false, serverTools: [WEB_SEARCH_SERVER_TOOL] })
    expect(sentUrl()).toBe('https://api.minimax.io/v1/responses')
  })

  it('server tool + the China platform host api.minimaxi.com → /v1/responses there too', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(jsonResponse(200, { output: [], usage: {} }))
    await run(
      { stream: false, serverTools: [WEB_SEARCH_SERVER_TOOL] },
      { baseUrl: 'https://api.minimaxi.com' },
    )
    expect(sentUrl()).toBe('https://api.minimaxi.com/v1/responses')
  })

  it('NO server tool + official host → /v1/chat/completions with the byte-identical body as before', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(
      jsonResponse(200, { choices: [{ message: { content: 'h' } }], usage: {} }),
    )
    await run({
      stream: false,
      model: 'minimax-m4',
      maxTokens: 800,
      system: 'rules',
      endUserId: 'mol_real',
      extraBody: { top_p: 0.9, temperature: 0.3 },
    })
    expect(sentUrl()).toBe('https://api.minimax.io/v1/chat/completions')
    // Pinned body: the chat-completions request for a no-server-tool call must
    // not move by a byte when the Responses path lands beside it.
    expect(sentBody()).toEqual({
      top_p: 0.9,
      temperature: 0.3,
      user: 'mol_real',
      model: 'minimax-m4',
      max_completion_tokens: 800,
      messages: [
        { role: 'system', content: 'rules' },
        { role: 'user', content: 'hi' },
      ],
      stream: false,
      thinking: { type: 'adaptive' },
      reasoning_split: true,
    })
  })

  it('server tool + custom host → stays on /v1/chat/completions and the server tool is dropped with a warning', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(
      jsonResponse(200, { choices: [{ message: { content: 'h' } }], usage: {} }),
    )
    const tools = [
      {
        name: 'add',
        description: 'sum',
        parameters: { type: 'object' },
        execute: async () => ({}),
      },
    ]
    loggerMocks.warn.mockClear()
    await run(
      { stream: false, tools, serverTools: [WEB_SEARCH_SERVER_TOOL] },
      { baseUrl: 'https://gateway.broker' },
    )
    expect(sentUrl()).toBe('https://gateway.broker/v1/chat/completions')
    const body = sentBody()
    // The function tool survives; the server-side web_search tool is gone.
    expect(body.tools).toEqual([
      {
        type: 'function',
        function: { name: 'add', description: 'sum', parameters: { type: 'object' } },
      },
    ])
    // The drop is announced, exactly once.
    expect(loggerMocks.warn).toHaveBeenCalledTimes(1)
  })
})

// ---------------------------------------------------------------------------
// Responses request shape (verified live 2026-12-06: every field below came
// back 200 on api.minimax.io/v1/responses).
// ---------------------------------------------------------------------------
describe('Responses request shape', () => {
  beforeEach(() => {
    ;(globalThis.fetch as ReturnType<typeof vi.fn>).mockResolvedValue(
      jsonResponse(200, { output: [], usage: {} }),
    )
  })

  it('builds the /v1/responses body: model, input, max_output_tokens, store:false, instructions, reasoning.effort, identity', async () => {
    await run(
      {
        stream: false,
        system: 'be terse',
        model: 'minimax-m4',
        maxTokens: 999,
        thinking: { type: 'enabled', budgetTokens: 0, effort: 'high' },
        endUserId: 'hash-1',
        requestId: 'req-abc',
        serverTools: [WEB_SEARCH_SERVER_TOOL],
      },
      { baseUrl: 'https://api.minimax.io' },
    )
    const body = sentBody()
    expect(body).toMatchObject({
      model: 'minimax-m4',
      instructions: 'be terse',
      max_output_tokens: 999,
      store: false,
      reasoning: { effort: 'high' },
      user: 'hash-1',
      metadata: { mol_request_id: 'req-abc' },
      input: [{ role: 'user', content: 'hi' }],
    })
    // Chat-completions-only params must not leak onto the Responses wire.
    expect(body).not.toHaveProperty('messages')
    expect(body).not.toHaveProperty('max_completion_tokens')
    expect(body).not.toHaveProperty('reasoning_effort')
    expect(body).not.toHaveProperty('thinking')
    expect(body).not.toHaveProperty('reasoning_split')
    expect(body).not.toHaveProperty('stream_options')
  })

  describe('system-role input delivery', () => {
    it('delivers a system-role message as a system input item in place when no system parameter is given', async () => {
      await run(
        {
          stream: false,
          messages: [
            { role: 'system', content: 'Answer with one word.' },
            { role: 'user', content: 'hello' },
          ],
          serverTools: [WEB_SEARCH_SERVER_TOOL],
        },
        { baseUrl: 'https://api.minimax.io' },
      )
      const body = sentBody()
      expect(body.instructions).toBeUndefined()
      expect(body.input).toEqual([
        { role: 'system', content: 'Answer with one word.' },
        { role: 'user', content: 'hello' },
      ])
    })

    it('sends the system parameter as instructions and the system-role message in its place in input', async () => {
      await run(
        {
          stream: false,
          system: 'Be brief.',
          messages: [
            { role: 'user', content: 'pick a color' },
            { role: 'system', content: 'Answer only in French.' },
            { role: 'user', content: 'hello' },
          ],
          serverTools: [WEB_SEARCH_SERVER_TOOL],
        },
        { baseUrl: 'https://api.minimax.io' },
      )
      const body = sentBody()
      expect(body.instructions).toBe('Be brief.')
      expect(body.input).toEqual([
        { role: 'user', content: 'pick a color' },
        { role: 'system', content: 'Answer only in French.' },
        { role: 'user', content: 'hello' },
      ])
    })

    it('delivers a system-role message carrying content blocks (text + attachment placeholder) in place', () => {
      const input = formatResponsesInput([
        {
          role: 'system',
          content: [
            { type: 'text', text: 'Rules apply.' },
            { type: 'document', mediaType: 'application/pdf', data: 'x' },
          ],
        },
        { role: 'user', content: 'hello' },
      ])
      expect(input).toEqual([
        {
          role: 'system',
          content: [
            { type: 'input_text', text: 'Rules apply.' },
            {
              type: 'input_text',
              text: '[Document attachment (application/pdf) — not supported by this provider]',
            },
          ],
        },
        { role: 'user', content: 'hello' },
      ])
    })
  })

  it('forwards function tools as {type:function,...,strict:false} and the server tool WITHOUT the abstract name', async () => {
    await run({
      stream: false,
      tools: [
        {
          name: 'add',
          description: 'sum',
          parameters: { type: 'object', properties: { a: { type: 'number' } } },
          execute: async () => ({}),
        },
      ],
      serverTools: [{ type: 'web_search', name: 'web_search', max_uses: 3 }],
    })
    expect(sentBody().tools).toEqual([
      {
        type: 'function',
        name: 'add',
        description: 'sum',
        parameters: { type: 'object', properties: { a: { type: 'number' } } },
        strict: false,
      },
      // Other fields on the marker pass through; only `name` is dropped.
      { type: 'web_search', max_uses: 3 },
    ])
  })

  it('maps toolChoice required and named-tool forms onto the Responses body', async () => {
    const tools = [
      {
        name: 'add',
        description: 'sum',
        parameters: { type: 'object' },
        execute: async () => ({}),
      },
    ]
    await run({
      stream: false,
      tools,
      toolChoice: 'required',
      serverTools: [WEB_SEARCH_SERVER_TOOL],
    })
    expect(sentBody().tool_choice).toBe('required')
    ;(globalThis.fetch as ReturnType<typeof vi.fn>).mockClear()
    ;(globalThis.fetch as ReturnType<typeof vi.fn>).mockResolvedValue(
      jsonResponse(200, { output: [], usage: {} }),
    )
    await run({
      stream: false,
      tools,
      toolChoice: { type: 'tool', name: 'add' },
      serverTools: [WEB_SEARCH_SERVER_TOOL],
    })
    expect(sentBody().tool_choice).toEqual({ type: 'function', name: 'add' })
  })

  it('extraBody is the BASE of the Responses body — structural fields win', async () => {
    await run({
      stream: false,
      maxTokens: 777,
      model: 'minimax-m4',
      system: 'real system',
      serverTools: [WEB_SEARCH_SERVER_TOOL],
      extraBody: {
        model: 'hijacked-model',
        max_output_tokens: 1,
        store: true,
        instructions: 'spoofed',
        top_p: 0.9,
      },
    })
    const body = sentBody()
    expect(body.model).toBe('minimax-m4')
    expect(body.max_output_tokens).toBe(777)
    expect(body.store).toBe(false)
    // The bond's own instructions (from params.system) win over the BYO value.
    expect(body.instructions).toBe('real system')
    // The BYO tunables ride through.
    expect(body.top_p).toBe(0.9)
  })
})

// ---------------------------------------------------------------------------
// Stateless replay: a prior tool call is a function_call item rebuilt from its
// tool_use block; the tool result a function_call_output; block order kept.
// Verified live 2026-12-06: reasoning / web_search_call items are NOT needed
// in the replay (the follow-up turn answered correctly and did not repeat the
// identical tool call without them), so nothing else is replayed.
// ---------------------------------------------------------------------------
describe('stateless replay input', () => {
  it('formats a two-turn tool conversation as function_call + function_call_output in block order', () => {
    const input = formatResponsesInput([
      { role: 'user', content: 'weather in Paris?' },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'Checking.' },
          { type: 'tool_use', id: 'call_1', name: 'get_weather', input: { city: 'Paris' } },
        ],
      },
      {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'call_1', content: 'Sunny 18C' }],
      },
    ])
    expect(input).toEqual([
      { role: 'user', content: 'weather in Paris?' },
      { role: 'assistant', content: [{ type: 'output_text', text: 'Checking.' }] },
      {
        type: 'function_call',
        call_id: 'call_1',
        name: 'get_weather',
        arguments: '{"city":"Paris"}',
      },
      { type: 'function_call_output', call_id: 'call_1', output: 'Sunny 18C' },
    ])
    // No reasoning / web_search_call replay items anywhere.
    expect(JSON.stringify(input)).not.toContain('web_search_call')
    expect(JSON.stringify(input)).not.toContain('"type":"reasoning"')
  })

  it('a two-turn conversation sent through chat() carries the replay items in input', async () => {
    ;(globalThis.fetch as ReturnType<typeof vi.fn>).mockResolvedValue(
      jsonResponse(200, { output: [], usage: {} }),
    )
    await run({
      stream: false,
      serverTools: [WEB_SEARCH_SERVER_TOOL],
      messages: [
        { role: 'user', content: 'weather?' },
        {
          role: 'assistant',
          content: [
            { type: 'tool_use', id: 'call_1', name: 'get_weather', input: { city: 'Paris' } },
          ],
        },
        {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'call_1', content: '{"tempC":18}' }],
        },
      ],
    })
    expect(sentBody().input).toEqual([
      { role: 'user', content: 'weather?' },
      {
        type: 'function_call',
        call_id: 'call_1',
        name: 'get_weather',
        arguments: '{"city":"Paris"}',
      },
      { type: 'function_call_output', call_id: 'call_1', output: '{"tempC":18}' },
    ])
  })

  it('never sends previous_response_id', async () => {
    ;(globalThis.fetch as ReturnType<typeof vi.fn>).mockResolvedValue(
      jsonResponse(200, { output: [], usage: {} }),
    )
    await run({ stream: false, serverTools: [WEB_SEARCH_SERVER_TOOL] })
    expect(sentBody()).not.toHaveProperty('previous_response_id')
  })
})

// ---------------------------------------------------------------------------
// Usage normalization.
// ---------------------------------------------------------------------------
describe('responsesUsage', () => {
  it('subtracts cached tokens from input, reports reasoning and cache reads, and only reports searches when they ran', () => {
    expect(
      responsesUsage(
        {
          input_tokens: 8153,
          output_tokens: 291,
          total_tokens: 8444,
          input_tokens_details: { cached_tokens: 4768 },
          output_tokens_details: { reasoning_tokens: 101 },
        },
        2,
      ),
    ).toEqual({
      inputTokens: 3385,
      outputTokens: 291,
      reasoningOutputTokens: 101,
      cacheReadInputTokens: 4768,
      webSearchRequests: 2,
    })
    expect(responsesUsage({ input_tokens: 10, output_tokens: 5 }, 0)).toEqual({
      inputTokens: 10,
      outputTokens: 5,
      cacheReadInputTokens: 0,
    })
  })
})

// ---------------------------------------------------------------------------
// Stream parsing — fixtures are the event shapes recorded live 2026-12-06
// (probe: one function tool + web_search, minimax-m4, api.minimax.io).
// ---------------------------------------------------------------------------
const RESPONSE_ID = '0764e6dc35cd8fa83fc4b3cc0ce9f4a5'

const created = (metadata: Record<string, string> = {}): unknown => ({
  type: 'response.created',
  sequence_number: 0,
  response: {
    id: RESPONSE_ID,
    object: 'response',
    created_at: 1796584397,
    model: 'MiniMax-M4',
    status: 'in_progress',
    output: [],
    output_text: null,
    usage: null,
    error: null,
    metadata,
  },
})

const searchAdded = (index: number, id: string, query: string): unknown => ({
  type: 'response.output_item.added',
  sequence_number: 10 + index,
  output_index: index,
  item: { id, type: 'web_search_call', status: 'in_progress', action: { type: 'search', query } },
})

const searchDone = (index: number, id: string, query: string): unknown => ({
  type: 'response.output_item.done',
  sequence_number: 20 + index,
  output_index: index,
  item: { id, type: 'web_search_call', status: 'completed', action: { type: 'search', query } },
})

const toolStart = (): unknown => ({
  type: 'response.output_item.added',
  sequence_number: 30,
  output_index: 6,
  item: {
    id: `${RESPONSE_ID}_fc_4`,
    type: 'function_call',
    status: 'in_progress',
    call_id: 'call_function_4ii61nx99peg_1',
    name: 'report_date',
    arguments: '',
  },
})

const toolDelta = (delta: string): unknown => ({
  type: 'response.function_call_arguments.delta',
  sequence_number: 31,
  output_index: 6,
  item_id: `${RESPONSE_ID}_fc_4`,
  delta,
})

const toolDone = (): unknown => ({
  type: 'response.output_item.done',
  sequence_number: 33,
  output_index: 6,
  item: {
    status: 'completed',
    call_id: 'call_function_4ii61nx99peg_1',
    name: 'report_date',
    arguments: '{"date": "2026-12-05"}',
    id: `${RESPONSE_ID}_fc_4`,
    type: 'function_call',
  },
})

const textDelta = (delta: string): unknown => ({
  type: 'response.output_text.delta',
  sequence_number: 40,
  output_index: 5,
  content_index: 0,
  item_id: `${RESPONSE_ID}_msg_5`,
  delta,
})

const reasoningDelta = (delta: string): unknown => ({
  type: 'response.reasoning_text.delta',
  sequence_number: 4,
  output_index: 0,
  content_index: 0,
  item_id: `${RESPONSE_ID}_rs`,
  delta,
})

const completedWith = (usage: unknown): unknown => ({
  type: 'response.completed',
  sequence_number: 43,
  response: {
    id: RESPONSE_ID,
    object: 'response',
    status: 'completed',
    usage,
    error: null,
    metadata: {},
  },
})

const LIVE_USAGE = {
  input_tokens: 8153,
  output_tokens: 291,
  total_tokens: 8444,
  input_tokens_details: { cached_tokens: 4768 },
  output_tokens_details: { reasoning_tokens: 101 },
}

describe('Responses stream parsing', () => {
  it('text, thinking, search snapshot, tool progress in order, terminal usage with the search count', async () => {
    ;(globalThis.fetch as ReturnType<typeof vi.fn>).mockResolvedValue(
      sseResponse([
        created(),
        reasoningDelta('Let me search.'),
        {
          type: 'response.output_text.delta',
          sequence_number: 5,
          output_index: 1,
          content_index: 0,
          item_id: 'x_msg',
          delta: 'I',
        },
        textDelta("I'll check the news."),
        searchAdded(2, 'call_function_a_1', 'AI news December 2026'),
        searchAdded(3, 'call_function_a_2', 'major AI announcement this week'),
        searchDone(2, 'call_function_a_1', 'AI news December 2026'),
        searchDone(3, 'call_function_a_2', 'major AI announcement this week'),
        toolStart(),
        toolDelta('{"date":'),
        toolDelta(' "2026-12-05"}'),
        toolDone(),
        completedWith(LIVE_USAGE),
      ]),
    )
    const events = await run({ serverTools: [WEB_SEARCH_SERVER_TOOL], requestId: 'req-1' })
    const types = events.map((e) => e.type)
    // Text and thinking flowed.
    expect(events.filter((e) => e.type === 'text')).toEqual([
      { type: 'text', content: 'I' },
      { type: 'text', content: "I'll check the news." },
    ])
    expect(events.filter((e) => e.type === 'thinking')).toEqual([
      { type: 'thinking', content: 'Let me search.' },
    ])
    // Tool progress in order: start → deltas → final tool_use.
    const iStart = types.indexOf('tool_use_start')
    const iDelta = types.indexOf('tool_input_delta')
    const iUse = types.indexOf('tool_use')
    expect(iStart).toBeGreaterThanOrEqual(0)
    expect(iStart).toBeLessThan(iDelta)
    expect(iDelta).toBeLessThan(iUse)
    expect(events[iStart]).toEqual({
      type: 'tool_use_start',
      id: 'call_function_4ii61nx99peg_1',
      name: 'report_date',
    })
    expect(events.filter((e) => e.type === 'tool_input_delta')).toEqual([
      { type: 'tool_input_delta', id: 'call_function_4ii61nx99peg_1', chars: 8, text: '{"date":' },
      {
        type: 'tool_input_delta',
        id: 'call_function_4ii61nx99peg_1',
        chars: 14,
        text: ' "2026-12-05"}',
      },
    ])
    expect(events[iUse]).toEqual({
      type: 'tool_use',
      id: 'call_function_4ii61nx99peg_1',
      name: 'report_date',
      input: { date: '2026-12-05' },
    })
    // Terminal usage with the search count (two web_search_call items ran).
    const done = events.find((e): e is Extract<ChatEvent, { type: 'done' }> => e.type === 'done')
    expect(done?.usage).toEqual({
      inputTokens: 3385,
      outputTokens: 291,
      reasoningOutputTokens: 101,
      cacheReadInputTokens: 4768,
      webSearchRequests: 2,
    })
    expect(done?.provider).toMatchObject({
      requestId: 'req-1',
      responseId: RESPONSE_ID,
      model: 'MiniMax-M4',
    })
    // The mid-stream usage snapshot fired when the first search started.
    const snapshot = events.find(
      (e): e is Extract<ChatEvent, { type: 'usage' }> => e.type === 'usage',
    )
    expect(snapshot?.usage).toEqual({ inputTokens: 0, outputTokens: 0, webSearchRequests: 1 })
    // Liveness: events that carry nothing to forward yield keep_alive.
    expect(events.some((e) => e.type === 'keep_alive')).toBe(true)
  })

  it('no search count and no usage snapshot when no web_search_call ran', async () => {
    ;(globalThis.fetch as ReturnType<typeof vi.fn>).mockResolvedValue(
      sseResponse([
        created(),
        textDelta('Answer.'),
        completedWith({ input_tokens: 10, output_tokens: 5, total_tokens: 15 }),
      ]),
    )
    const events = await run({ serverTools: [WEB_SEARCH_SERVER_TOOL] })
    const done = events.find((e): e is Extract<ChatEvent, { type: 'done' }> => e.type === 'done')
    expect(done?.usage).toEqual({ inputTokens: 10, outputTokens: 5, cacheReadInputTokens: 0 })
    expect(events.some((e) => e.type === 'usage')).toBe(false)
  })

  it('a stream cut before any terminal event is a truncated turn: one sanitized error, never a done', async () => {
    ;(globalThis.fetch as ReturnType<typeof vi.fn>).mockResolvedValue(
      sseResponse([created(), textDelta('partial')]),
    )
    const events = await run({ serverTools: [WEB_SEARCH_SERVER_TOOL] })
    expect(events.filter((e) => e.type === 'error')).toEqual([
      {
        type: 'error',
        message: 'AI service error. Please try again.',
        errorKey: 'ai.error.apiError',
      },
    ])
    expect(events.some((e) => e.type === 'done')).toBe(false)
    expect(events[events.length - 1]?.type).toBe('error')
  })

  it('an in-stream response.failed yields the sanitized error and no done', async () => {
    ;(globalThis.fetch as ReturnType<typeof vi.fn>).mockResolvedValue(
      sseResponse([
        created(),
        {
          type: 'response.failed',
          sequence_number: 5,
          response: {
            id: RESPONSE_ID,
            status: 'failed',
            error: { code: 'internal_error', message: 'The model failed to generate.' },
          },
        },
      ]),
    )
    const events = await run({ serverTools: [WEB_SEARCH_SERVER_TOOL] })
    expect(events.filter((e) => e.type === 'error')).toEqual([
      {
        type: 'error',
        message: 'AI service error. Please try again.',
        errorKey: 'ai.error.apiError',
      },
    ])
    expect(events.some((e) => e.type === 'done')).toBe(false)
  })

  it('a bare in-stream error event yields the sanitized error and no done', async () => {
    ;(globalThis.fetch as ReturnType<typeof vi.fn>).mockResolvedValue(
      sseResponse([
        created(),
        { type: 'error', code: 'rate_limit_exceeded', message: 'Too many requests.' },
      ]),
    )
    const events = await run({ serverTools: [WEB_SEARCH_SERVER_TOOL] })
    expect(events.filter((e) => e.type === 'error')).toEqual([
      {
        type: 'error',
        message: 'AI rate limit exceeded. Please try again shortly.',
        errorKey: 'ai.error.apiError',
      },
    ])
    expect(events.some((e) => e.type === 'done')).toBe(false)
  })

  it('response.incomplete is a terminal event with usage (reasoning ate the budget)', async () => {
    ;(globalThis.fetch as ReturnType<typeof vi.fn>).mockResolvedValue(
      sseResponse([
        created(),
        reasoningDelta('Thinking...'),
        {
          type: 'response.incomplete',
          sequence_number: 9,
          response: {
            id: RESPONSE_ID,
            status: 'incomplete',
            incomplete_details: { reason: 'max_output_tokens' },
            usage: { input_tokens: 100, output_tokens: 48, total_tokens: 148 },
          },
        },
      ]),
    )
    const events = await run({ serverTools: [WEB_SEARCH_SERVER_TOOL] })
    const done = events.find((e): e is Extract<ChatEvent, { type: 'done' }> => e.type === 'done')
    expect(done?.usage).toEqual({ inputTokens: 100, outputTokens: 48, cacheReadInputTokens: 0 })
    expect(events.some((e) => e.type === 'error')).toBe(false)
  })

  it('the caller abort rethrows the caller reason, untouched', async () => {
    const controller = new AbortController()
    ;(globalThis.fetch as ReturnType<typeof vi.fn>).mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Headers(),
      body: {
        getReader: () => ({
          read: () => {
            controller.abort()
            return Promise.reject(new DOMException('This operation was aborted', 'AbortError'))
          },
          cancel: vi.fn().mockResolvedValue(undefined),
          releaseLock: () => {},
        }),
      },
    })
    await expect(
      (async () => {
        for await (const _ of createProvider({ apiKey: 'k' }).chat({
          messages: [{ role: 'user', content: 'h' }],
          signal: controller.signal,
          serverTools: [WEB_SEARCH_SERVER_TOOL],
        })) {
          // drain
        }
      })(),
    ).rejects.toThrow(/aborted/)
  })

  it('the bond default timeout firing mid-stream yields the sanitized error event', async () => {
    ;(globalThis.fetch as ReturnType<typeof vi.fn>).mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Headers(),
      body: {
        getReader: () => ({
          read: () =>
            Promise.reject(
              new DOMException('The operation was aborted due to timeout', 'TimeoutError'),
            ),
          cancel: vi.fn().mockResolvedValue(undefined),
          releaseLock: () => {},
        }),
      },
    })
    const events = await run({ serverTools: [WEB_SEARCH_SERVER_TOOL] })
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      type: 'error',
      message: 'AI service error. Please try again.',
      errorKey: 'ai.error.apiError',
    })
  })

  it('cancels the response body when the stream stops early', async () => {
    const cancel = vi.fn().mockResolvedValue(undefined)
    ;(globalThis.fetch as ReturnType<typeof vi.fn>).mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Headers(),
      body: {
        getReader: () => ({
          read: vi
            .fn()
            .mockResolvedValueOnce({
              done: false,
              value: new TextEncoder().encode(
                `data: ${JSON.stringify(created())}\n\ndata: ${JSON.stringify({
                  type: 'error',
                  code: 'internal_error',
                  message: 'boom',
                })}\n\n`,
              ),
            })
            .mockResolvedValue({ done: true, value: undefined }),
          cancel,
          releaseLock: vi.fn(),
        }),
      },
    })
    const events = await run({ serverTools: [WEB_SEARCH_SERVER_TOOL] })
    expect(events.some((e) => e.type === 'error')).toBe(true)
    expect(cancel).toHaveBeenCalledTimes(1)
  })
})

// ---------------------------------------------------------------------------
// Identity check — MiniMax echoes the request's `metadata` verbatim in the
// response envelope (verified live 2026-12-06, response.created and the final
// response object); a reply carrying somebody else's identity is not ours.
// ---------------------------------------------------------------------------
describe('Responses identity check', () => {
  it('refuses a reply whose echoed mol_request_id is not ours', async () => {
    ;(globalThis.fetch as ReturnType<typeof vi.fn>).mockResolvedValue(
      sseResponse([
        created({ mol_request_id: 'someone-elses-request' }),
        textDelta('their answer'),
        completedWith({ input_tokens: 1, output_tokens: 1 }),
      ]),
    )
    const events = await run({ serverTools: [WEB_SEARCH_SERVER_TOOL], requestId: 'req-ours' })
    expect(events.some((e) => e.type === 'text')).toBe(false)
    expect(events.filter((e) => e.type === 'error')).toEqual([
      {
        type: 'error',
        message: 'AI service error. Please try again.',
        errorKey: 'ai.error.apiError',
      },
    ])
    expect(events.some((e) => e.type === 'done')).toBe(false)
  })

  it('accepts a reply whose echoed mol_request_id matches, and reports the reply ids', async () => {
    ;(globalThis.fetch as ReturnType<typeof vi.fn>).mockResolvedValue(
      sseResponse([
        created({ mol_request_id: 'req-ours' }),
        textDelta('our answer'),
        completedWith({ input_tokens: 1, output_tokens: 1 }),
      ]),
    )
    const events = await run({ serverTools: [WEB_SEARCH_SERVER_TOOL], requestId: 'req-ours' })
    expect(events.some((e) => e.type === 'text')).toBe(true)
    expect(events.some((e) => e.type === 'error')).toBe(false)
    const done = events.find((e): e is Extract<ChatEvent, { type: 'done' }> => e.type === 'done')
    expect(done?.provider).toMatchObject({ requestId: 'req-ours', responseId: RESPONSE_ID })
  })

  it('refuses a reply echoing a foreign top-level request_id', async () => {
    ;(globalThis.fetch as ReturnType<typeof vi.fn>).mockResolvedValue(
      sseResponse([
        {
          type: 'response.created',
          sequence_number: 0,
          response: { id: RESPONSE_ID },
          request_id: 'foreign-1',
        },
        textDelta('their answer'),
        completedWith({ input_tokens: 1, output_tokens: 1 }),
      ]),
    )
    const events = await run({ serverTools: [WEB_SEARCH_SERVER_TOOL], requestId: 'req-ours' })
    expect(events.some((e) => e.type === 'text')).toBe(false)
    expect(events.some((e) => e.type === 'error')).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// Non-streaming parsing.
// ---------------------------------------------------------------------------
describe('Responses non-streaming parsing', () => {
  it('parses output items into thinking / text / tool_use and a done with the search count', async () => {
    ;(globalThis.fetch as ReturnType<typeof vi.fn>).mockResolvedValue(
      jsonResponse(200, {
        id: RESPONSE_ID,
        object: 'response',
        model: 'MiniMax-M4',
        status: 'completed',
        output: [
          {
            id: `${RESPONSE_ID}_rs`,
            type: 'reasoning',
            status: 'completed',
            summary: [],
            content: [{ type: 'reasoning_text', text: 'Need to check.' }],
          },
          {
            id: `${RESPONSE_ID}_msg`,
            type: 'message',
            status: 'completed',
            role: 'assistant',
            content: [{ type: 'output_text', text: 'Lead-in sentence.', annotations: [] }],
          },
          {
            id: 'call_function_y62s3l9u9wil_1',
            type: 'web_search_call',
            status: 'completed',
            action: { type: 'search', query: 'latest MiniMax model announcement 2026' },
          },
          {
            id: `${RESPONSE_ID}_fc_0_r1`,
            type: 'function_call',
            status: 'completed',
            call_id: 'call_function_566ufbsdetvb_1',
            name: 'report_name',
            arguments: '{"name": "MiniMax M4"}',
          },
          {
            id: `${RESPONSE_ID}_msg_r1`,
            type: 'message',
            status: 'completed',
            role: 'assistant',
            content: [{ type: 'output_text', text: 'The model is MiniMax M4.', annotations: [] }],
          },
        ],
        usage: {
          input_tokens: 2782,
          output_tokens: 222,
          total_tokens: 3004,
          input_tokens_details: { cached_tokens: 1016 },
          output_tokens_details: { reasoning_tokens: 160 },
        },
      }),
    )
    const events = await run({ stream: false, serverTools: [WEB_SEARCH_SERVER_TOOL] })
    // Items parse in output order.
    expect(events).toEqual([
      { type: 'thinking', content: 'Need to check.' },
      { type: 'text', content: 'Lead-in sentence.' },
      {
        type: 'tool_use',
        id: 'call_function_566ufbsdetvb_1',
        name: 'report_name',
        input: { name: 'MiniMax M4' },
      },
      { type: 'text', content: 'The model is MiniMax M4.' },
      {
        type: 'done',
        usage: {
          inputTokens: 1766,
          outputTokens: 222,
          reasoningOutputTokens: 160,
          cacheReadInputTokens: 1016,
          webSearchRequests: 1,
        },
      },
    ])
  })

  it('malformed function-call arguments fall back to empty input', () => {
    const events = [
      ...parseResponsesNonStreaming({
        output: [
          {
            id: 'fc',
            type: 'function_call',
            status: 'completed',
            call_id: 'call_x',
            name: 'noop',
            arguments: 'not-json',
          },
        ],
        usage: {},
      }),
    ]
    expect(events.filter((e) => e.type === 'tool_use')).toEqual([
      { type: 'tool_use', id: 'call_x', name: 'noop', input: {} },
    ])
  })

  it('transport failure before a response yields exactly one sanitized error (retry loop shared with chat-completions)', async () => {
    ;(globalThis.fetch as ReturnType<typeof vi.fn>).mockRejectedValue(new TypeError('fetch failed'))
    const events = await run({ stream: false, serverTools: [WEB_SEARCH_SERVER_TOOL] })
    expect(events).toEqual([
      {
        type: 'error',
        message: 'AI service error. Please try again.',
        errorKey: 'ai.error.apiError',
      },
    ])
    expect(globalThis.fetch).toHaveBeenCalledTimes(1)
  })

  it('an HTTP 400 on the Responses path yields the invalid-request error event', async () => {
    ;(globalThis.fetch as ReturnType<typeof vi.fn>).mockResolvedValue(
      jsonResponse(400, {
        error: { message: 'invalid params, unknown model (2013)', code: 'invalid_prompt' },
      }),
    )
    const events = await run({ stream: false, serverTools: [WEB_SEARCH_SERVER_TOOL] })
    expect(events).toEqual([
      {
        type: 'error',
        message: 'AI request was invalid — check the model and request parameters.',
        errorKey: 'ai.error.apiError',
      },
    ])
  })
})
