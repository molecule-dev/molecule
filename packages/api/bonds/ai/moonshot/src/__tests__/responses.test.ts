// Unit tests for the Moonshot Responses API transport (`/v1/responses`).
//
// The SSE fixtures below are the event shapes recorded LIVE on
// api.moonshot.ai against kimi-k3.1-pro on 2026-12-06 (search + reasoning +
// function call + text in one stream); the acceptance facts they assert
// (tool_choice forms rejected, store accepted, identity echo absent) were
// probed live the same day. See the module docs in ../responses.ts.

vi.mock('@molecule/api-i18n', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  t: vi.fn((_key: string, _values?: unknown, options?: { defaultValue?: string }) => {
    return options?.defaultValue ?? _key
  }),
}))

const { loggerMock } = vi.hoisted(() => ({
  loggerMock: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}))

vi.mock('@molecule/api-bond', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  // ONE stable instance: the provider captures its logger at import time, so
  // assertions must read the same object the production code logs through.
  getLogger: () => loggerMock,
}))

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { ChatEvent, ChatParams } from '@molecule/api-ai'

import { createProvider } from '../provider.js'
import { formatResponsesInput, parseResponsesNonStreaming } from '../responses.js'

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

/**
 * Build a mock SSE `Response` from Responses API events (shapes captured from
 * the live API, 2026-12-06).
 */
function sseResponse(events: unknown[]): Response {
  const encoder = new TextEncoder()
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const e of events) {
        const type = (e as { type: string }).type
        controller.enqueue(encoder.encode(`event: ${type}\ndata: ${JSON.stringify(e)}\n\n`))
      }
      controller.close()
    },
  })
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

/** Run one chat() call and collect its events. */
async function run(params: Partial<ChatParams>, config = {}): Promise<ChatEvent[]> {
  const provider = createProvider({ apiKey: 'k', ...config })
  const events: ChatEvent[] = []
  for await (const e of provider.chat({ messages: [{ role: 'user', content: 'hi' }], ...params })) {
    events.push(e)
  }
  return events
}

/** The JSON body of the first fetch call. */
function sentBody(): Record<string, unknown> {
  const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
  return JSON.parse((fetch.mock.calls[0][1] as RequestInit).body as string)
}

const noKeepAlive = (events: ChatEvent[]): ChatEvent[] =>
  events.filter((e) => e.type !== 'keep_alive')

const WEATHER_TOOL = {
  name: 'get_weather',
  description: 'Get the current weather for a city.',
  parameters: {
    type: 'object',
    properties: { city: { type: 'string', description: 'City name' } },
    required: ['city'],
  },
  execute: async () => ({ temperatureC: 18, condition: 'sunny' }),
}

const SEARCH_TOOL_MARKER = { type: 'web_search', name: 'web_search' }

beforeEach(() => {
  // Requests with server tools may resolve reasoning effort from this env var
  // on the chat-completions path; pin it so bodies are deterministic.
  delete process.env.KIMI_REASONING_EFFORT
  delete process.env.MOONSHOT_BASE_URL
  vi.stubGlobal('fetch', vi.fn())
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

// ---------------------------------------------------------------------------
// Path decision
// ---------------------------------------------------------------------------

describe('endpoint decision', () => {
  const responsesOk = (): Response => jsonResponse(200, { output: [], usage: {}, store: false })
  const completionsOk = (): Response =>
    jsonResponse(200, { choices: [{ message: { content: 'hi' } }], usage: {} })

  it('routes a request WITH server tools on the default official host to /v1/responses', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(responsesOk())
    await run({ stream: false, serverTools: [SEARCH_TOOL_MARKER] })
    expect(fetch.mock.calls[0][0]).toBe('https://api.moonshot.ai/v1/responses')
  })

  it('routes server tools on api.moonshot.cn (the China host) to /v1/responses too', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(responsesOk())
    await run(
      { stream: false, serverTools: [SEARCH_TOOL_MARKER] },
      {
        baseUrl: 'https://api.moonshot.cn',
      },
    )
    expect(fetch.mock.calls[0][0]).toBe('https://api.moonshot.cn/v1/responses')
  })

  it('keeps a request WITHOUT server tools on chat/completions with a byte-identical body', async () => {
    // The pre-existing contract: nothing about a plain request may change —
    // same URL, same body, same parser. (The default model is kimi-k3.1-pro-
    // highspeed, a k3-family id, so no `thinking`/`reasoning_effort` knob is
    // sent — the family rules the chat-completions body has always applied.)
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(completionsOk())
    await run({})
    expect(fetch.mock.calls[0][0]).toBe('https://api.moonshot.ai/v1/chat/completions')
    expect(sentBody()).toEqual({
      model: 'kimi-k3.1-pro-highspeed',
      max_completion_tokens: 4096,
      messages: [{ role: 'user', content: 'hi' }],
      stream: true,
      stream_options: { include_usage: true },
    })
  })

  it('drops server tools with a warning on a custom host (stays on chat/completions)', async () => {
    // Server-side web search is a Moonshot-host capability. On a re-host the
    // request must not carry the server tool markers (the host would 400 on
    // them, or silently ignore them) — they are dropped with one warn.
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(completionsOk())
    await run(
      { stream: false, serverTools: [SEARCH_TOOL_MARKER], tools: [WEATHER_TOOL] },
      { baseUrl: 'https://api.deepinfra.com/v1/openai', completionsPath: '/chat/completions' },
    )
    expect(fetch.mock.calls[0][0]).toBe('https://api.deepinfra.com/v1/openai/chat/completions')
    const body = sentBody()
    expect(body.tools).toEqual([
      {
        type: 'function',
        function: {
          name: 'get_weather',
          description: 'Get the current weather for a city.',
          parameters: WEATHER_TOOL.parameters,
        },
      },
    ])
    expect(loggerMock.warn).toHaveBeenCalledTimes(1)
  })
})

// ---------------------------------------------------------------------------
// Responses request shape
// ---------------------------------------------------------------------------

describe('Responses request shape', () => {
  beforeEach(() => {
    ;(globalThis.fetch as ReturnType<typeof vi.fn>).mockResolvedValue(
      jsonResponse(200, { output: [], usage: {}, store: false }),
    )
  })

  it('sends store:false, instructions, reasoning.effort, max_output_tokens, safety_identifier', async () => {
    await run({
      stream: false,
      system: 'be terse',
      serverTools: [SEARCH_TOOL_MARKER],
      model: 'kimi-k3.1-pro',
      maxTokens: 999,
      thinking: { type: 'enabled', budgetTokens: 8_000, effort: 'low' },
      endUserId: 'mol-hash-1',
    })
    const body = sentBody()
    expect(body).toMatchObject({
      model: 'kimi-k3.1-pro',
      instructions: 'be terse',
      max_output_tokens: 999,
      store: false,
      reasoning: { effort: 'low' },
      safety_identifier: 'mol-hash-1',
      // A string message rides as one input_text part (see formatResponsesInput).
      input: [{ role: 'user', content: [{ type: 'input_text', text: 'hi' }] }],
    })
    // Encrypted reasoning is NOT an accepted include on this vendor (live
    // 2026-12-06: the reasoning item carries no encrypted_content; the enum is
    // web-search-only), so none is requested.
    expect(body).not.toHaveProperty('include')
    expect(body).not.toHaveProperty('messages')
    expect(body).not.toHaveProperty('max_completion_tokens')
    expect(body).not.toHaveProperty('reasoning_effort')
    // Temperature: kimi-k3 models fix it upstream (catalog rejectsTemperature).
    expect(body).not.toHaveProperty('temperature')
  })

  it('sends reasoning.effort only for a level the model documents', async () => {
    // kimi-k3.2-flash takes five levels on this endpoint too (each served live
    // beside a web search on 2026-12-28); the other K3 ids keep the three they
    // document, because the endpoint ignores an undocumented level and would
    // run the turn at the upstream default, max.
    const cases: Array<[model: string, effort: string, sent: string | undefined]> = [
      ['kimi-k3.2-flash', 'low', 'low'],
      ['kimi-k3.2-flash', 'medium', 'medium'],
      ['kimi-k3.2-flash', 'high', 'high'],
      ['kimi-k3.2-flash', 'xhigh', 'xhigh'],
      ['kimi-k3.2-flash', 'max', 'max'],
      ['kimi-k3.1-pro', 'medium', undefined],
      ['kimi-k3.1-pro-highspeed', 'xhigh', undefined],
      ['kimi-k3', 'medium', undefined],
    ]
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    for (const [model, effort, sent] of cases) {
      fetch.mockClear()
      await run({
        stream: false,
        serverTools: [SEARCH_TOOL_MARKER],
        model,
        thinking: { type: 'enabled', budgetTokens: 8_000, effort },
      })
      const body = sentBody()
      expect(body.reasoning, `${model} ${effort}`).toEqual(
        sent === undefined ? undefined : { effort: sent },
      )
      expect(body).not.toHaveProperty('reasoning_effort')
    }
  })

  it('reads the effort levels from the CATALOG id, not a re-host alias', async () => {
    await run(
      {
        stream: false,
        serverTools: [SEARCH_TOOL_MARKER],
        model: 'kimi-k3.2-flash',
        thinking: { type: 'enabled', budgetTokens: 8_000, effort: 'xhigh' },
      },
      { modelMap: { 'kimi-k3.2-flash': 'k32-alias' } },
    )
    expect(sentBody()).toMatchObject({ model: 'k32-alias', reasoning: { effort: 'xhigh' } })
  })

  describe('system-role input delivery', () => {
    it('delivers a system-role message as a system input item in place when no system parameter is given', async () => {
      await run({
        stream: false,
        messages: [
          { role: 'system', content: 'Answer with one word.' },
          { role: 'user', content: 'hello' },
        ],
        serverTools: [SEARCH_TOOL_MARKER],
      })
      const body = sentBody()
      expect(body.instructions).toBeUndefined()
      expect(body.input).toEqual([
        { role: 'system', content: [{ type: 'input_text', text: 'Answer with one word.' }] },
        { role: 'user', content: [{ type: 'input_text', text: 'hello' }] },
      ])
    })

    it('sends the system parameter as instructions and the system-role message in its place in input', async () => {
      await run({
        stream: false,
        system: 'Be brief.',
        messages: [
          { role: 'user', content: 'pick a color' },
          { role: 'system', content: 'Answer only in French.' },
          { role: 'user', content: 'hello' },
        ],
        serverTools: [SEARCH_TOOL_MARKER],
      })
      const body = sentBody()
      expect(body.instructions).toBe('Be brief.')
      expect(body.input).toEqual([
        { role: 'user', content: [{ type: 'input_text', text: 'pick a color' }] },
        { role: 'system', content: [{ type: 'input_text', text: 'Answer only in French.' }] },
        { role: 'user', content: [{ type: 'input_text', text: 'hello' }] },
      ])
    })

    it('delivers a system-role message carrying content blocks (text + attachment placeholder) in place', () => {
      const input = formatResponsesInput(
        [
          {
            role: 'system',
            content: [
              { type: 'text', text: 'Rules apply.' },
              { type: 'document', mediaType: 'application/pdf', data: 'x' },
            ],
          },
          { role: 'user', content: 'hello' },
        ],
        'kimi-k3.1-pro',
      )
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
        { role: 'user', content: [{ type: 'input_text', text: 'hello' }] },
      ])
    })

    it('never sends a bare content string: every text message rides as parts, the only form the web search runs for', () => {
      // Live 2026-12-28 on api.moonshot.ai (kimi-k3.2-flash and kimi-k3.1-pro): a
      // message item whose content is a bare string came back with no search on
      // every send; the same words as an input_text / output_text part searched
      // every time.
      const input = formatResponsesInput(
        [
          { role: 'system', content: 'Be terse.' },
          { role: 'user', content: 'top news today?' },
          { role: 'assistant', content: 'Here is one headline.' },
          { role: 'user', content: [{ type: 'text', text: 'another one' }] },
        ],
        'kimi-k3.2-flash',
      )
      expect(input).toEqual([
        { role: 'system', content: [{ type: 'input_text', text: 'Be terse.' }] },
        { role: 'user', content: [{ type: 'input_text', text: 'top news today?' }] },
        { role: 'assistant', content: [{ type: 'output_text', text: 'Here is one headline.' }] },
        { role: 'user', content: [{ type: 'input_text', text: 'another one' }] },
      ])
    })

    it('drops empty text instead of sending it: the endpoint refuses an empty part and an empty message with 400', () => {
      // Live 2026-12-28: `{ type: 'input_text', text: '' }` → 400 "text content
      // is empty"; a message with nothing in it → 400 "the message at position 0
      // with role 'user' must not be empty".
      const input = formatResponsesInput(
        [
          { role: 'user', content: '' },
          {
            role: 'user',
            content: [
              { type: 'text', text: '' },
              { type: 'text', text: 'real' },
            ],
          },
          { role: 'assistant', content: [{ type: 'text', text: '' }] },
          {
            role: 'assistant',
            content: [
              { type: 'text', text: '' },
              { type: 'image', mediaType: 'image/png', data: 'AAA' },
            ],
          },
        ],
        'kimi-k3.2-flash',
      )
      expect(input).toEqual([
        { role: 'user', content: [{ type: 'input_text', text: 'real' }] },
        {
          role: 'assistant',
          content: [{ type: 'input_image', image_url: 'data:image/png;base64,AAA' }],
        },
      ])
    })
  })

  it('omits tool_choice entirely even when the caller forces one (both forms 400 live)', async () => {
    // Verified live 2026-12-06: 'required' → 400 "unsupported tool_choice
    // value"; a named {type:'function',name} → 400 "incompatible with thinking
    // enabled". Only 'auto' (the default) is served, so neither is sent.
    await run({
      stream: false,
      serverTools: [SEARCH_TOOL_MARKER],
      tools: [WEATHER_TOOL],
      toolChoice: 'required',
    })
    expect(sentBody()).not.toHaveProperty('tool_choice')

    ;(globalThis.fetch as ReturnType<typeof vi.fn>).mockClear()
    await run({
      stream: false,
      serverTools: [SEARCH_TOOL_MARKER],
      tools: [WEATHER_TOOL],
      toolChoice: { type: 'tool', name: 'get_weather' },
    })
    expect(sentBody()).not.toHaveProperty('tool_choice')
  })

  it('sends flat non-strict function tools plus the server tool with its name dropped', async () => {
    await run({
      stream: false,
      serverTools: [
        { type: 'web_search', name: 'web_search', filters: { allowed_domains: ['x'] } },
      ],
      tools: [WEATHER_TOOL],
    })
    expect(sentBody().tools).toEqual([
      {
        type: 'function',
        name: 'get_weather',
        description: 'Get the current weather for a city.',
        parameters: WEATHER_TOOL.parameters,
        strict: false,
      },
      { type: 'web_search', filters: { allowed_domains: ['x'] } },
    ])
  })

  it('extraBody is the base of the body; structural fields win', async () => {
    await run({
      stream: false,
      serverTools: [SEARCH_TOOL_MARKER],
      model: 'kimi-k3.1-pro',
      maxTokens: 512,
      extraBody: {
        model: 'SOMETHING-ELSE',
        max_output_tokens: 1,
        prompt_cache_key: 'conv-1',
      },
    })
    const body = sentBody()
    expect(body.model).toBe('kimi-k3.1-pro')
    expect(body.max_output_tokens).toBe(512)
    expect(body.prompt_cache_key).toBe('conv-1')
  })

  it('replays tool_use / tool_result as function_call / function_call_output items in block order', async () => {
    await run({
      stream: false,
      serverTools: [SEARCH_TOOL_MARKER],
      messages: [
        { role: 'user', content: 'weather?' },
        {
          role: 'assistant',
          content: [
            { type: 'text', text: 'Checking.' },
            { type: 'tool_use', id: 'call_1', name: 'get_weather', input: { city: 'Paris' } },
          ],
        },
        {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'call_1', content: 'Sunny' }],
        },
      ],
    })
    expect(sentBody().input).toEqual([
      { role: 'user', content: [{ type: 'input_text', text: 'weather?' }] },
      { role: 'assistant', content: [{ type: 'output_text', text: 'Checking.' }] },
      {
        type: 'function_call',
        call_id: 'call_1',
        name: 'get_weather',
        arguments: '{"city":"Paris"}',
      },
      { type: 'function_call_output', call_id: 'call_1', output: 'Sunny' },
    ])
  })

  it('turns document/audio/video blocks into visible text placeholders and images into input_image', async () => {
    await run({
      stream: false,
      serverTools: [SEARCH_TOOL_MARKER],
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'files:' },
            { type: 'document', mediaType: 'application/pdf', data: 'AAA' },
            { type: 'audio', mediaType: 'audio/wav', data: 'BBB' },
            { type: 'video', mediaType: 'video/mp4', data: 'CCC' },
            { type: 'image', mediaType: 'image/png', data: 'DDD' },
          ],
        },
      ],
    })
    expect(sentBody().input).toEqual([
      {
        role: 'user',
        content: [
          { type: 'input_text', text: 'files:' },
          {
            type: 'input_text',
            text: '[Document attachment (application/pdf) — not supported by this provider]',
          },
          {
            type: 'input_text',
            text: '[Audio attachment (audio/wav) — not supported by this provider]',
          },
          {
            type: 'input_text',
            text: '[Video attachment (video/mp4) — not supported by this provider]',
          },
          { type: 'input_image', image_url: 'data:image/png;base64,DDD' },
        ],
      },
    ])
  })
})

// ---------------------------------------------------------------------------
// Streaming parse — the recorded live event mix
// ---------------------------------------------------------------------------

// One full live-shaped turn: search → reasoning → function call → text → done.
const searchAdded = {
  type: 'response.output_item.added',
  item: { id: 'ws_1', type: 'web_search_call', status: 'in_progress' },
}
const searchItem = {
  id: 'ws_1',
  type: 'web_search_call',
  status: 'completed',
  action: { type: 'search', query: 'top tech news 2026-12-06' },
}
const reasoningItem = {
  id: 'rs_1',
  type: 'reasoning',
  status: 'completed',
  summary: [{ type: 'summary_text', text: 'Thinking about it' }],
}
const functionCallItem = {
  id: 'fc_1',
  type: 'function_call',
  status: 'completed',
  call_id: 'call_1',
  name: 'get_weather',
  arguments: '{"city":"Paris"}',
}
const completedUsage = {
  input_tokens: 10,
  input_tokens_details: { cached_tokens: 4, cache_write_tokens: 0 },
  output_tokens: 3,
  output_tokens_details: { reasoning_tokens: 2 },
  total_tokens: 13,
}
const completed = {
  type: 'response.completed',
  response: { id: 'resp_1', model: 'kimi-k3.1-pro', status: 'completed', usage: completedUsage },
}

const LIVE_EVENT_MIX = [
  {
    type: 'response.created',
    response: { id: 'resp_1', model: 'kimi-k3.1-pro', status: 'in_progress', store: false },
  },
  {
    type: 'response.in_progress',
    response: { id: 'resp_1', model: 'kimi-k3.1-pro', status: 'in_progress', store: false },
  },
  searchAdded,
  { type: 'response.web_search_call.in_progress', item_id: 'ws_1' },
  { type: 'response.web_search_call.searching', item_id: 'ws_1' },
  { type: 'response.web_search_call.completed', item_id: 'ws_1' },
  { type: 'response.output_item.done', item: searchItem },
  {
    type: 'response.output_item.added',
    item: { id: 'rs_1', type: 'reasoning', status: 'in_progress', summary: [] },
  },
  { type: 'response.reasoning_summary_part.added', item_id: 'rs_1' },
  { type: 'response.reasoning_summary_text.delta', item_id: 'rs_1', delta: 'Thinking ' },
  { type: 'response.reasoning_summary_text.delta', item_id: 'rs_1', delta: 'about it' },
  { type: 'response.reasoning_summary_text.done', item_id: 'rs_1', text: 'Thinking about it' },
  { type: 'response.reasoning_summary_part.done', item_id: 'rs_1' },
  { type: 'response.output_item.done', item: reasoningItem },
  {
    type: 'response.output_item.added',
    item: {
      id: 'fc_1',
      type: 'function_call',
      status: 'in_progress',
      call_id: 'call_1',
      name: 'get_weather',
      arguments: '',
    },
  },
  { type: 'response.function_call_arguments.delta', item_id: 'fc_1', delta: '{"city":' },
  { type: 'response.function_call_arguments.delta', item_id: 'fc_1', delta: '"Paris"}' },
  { type: 'response.function_call_arguments.done', item_id: 'fc_1', arguments: '{"city":"Paris"}' },
  { type: 'response.output_item.done', item: functionCallItem },
  {
    type: 'response.output_item.added',
    item: { id: 'msg_1', type: 'message', status: 'in_progress', role: 'assistant', content: [] },
  },
  {
    type: 'response.content_part.added',
    item_id: 'msg_1',
    part: { type: 'output_text', text: '' },
  },
  { type: 'response.output_text.delta', item_id: 'msg_1', delta: 'Hello' },
  { type: 'response.output_text.done', item_id: 'msg_1', text: 'Hello' },
  {
    type: 'response.content_part.done',
    item_id: 'msg_1',
    part: { type: 'output_text', text: 'Hello' },
  },
  {
    type: 'response.output_item.done',
    item: {
      id: 'msg_1',
      type: 'message',
      status: 'completed',
      role: 'assistant',
      content: [{ type: 'output_text', text: 'Hello', annotations: [] }],
    },
  },
  completed,
]

describe('Responses parsing — streaming (live event mix)', () => {
  it('parses thinking, search snapshot, tool progress, text and the terminal usage in order', async () => {
    ;(globalThis.fetch as ReturnType<typeof vi.fn>).mockResolvedValue(sseResponse(LIVE_EVENT_MIX))
    const events = noKeepAlive(await run({ serverTools: [SEARCH_TOOL_MARKER], requestId: 'req-1' }))
    expect(events).toEqual([
      // The search START meters a snapshot so a turn cut mid-search still bills.
      { type: 'usage', usage: { inputTokens: 0, outputTokens: 0, webSearchRequests: 1 } },
      { type: 'thinking', content: 'Thinking ' },
      { type: 'thinking', content: 'about it' },
      { type: 'tool_use_start', id: 'call_1', name: 'get_weather' },
      { type: 'tool_input_delta', id: 'call_1', chars: 8, text: '{"city":' },
      { type: 'tool_input_delta', id: 'call_1', chars: 8, text: '"Paris"}' },
      {
        type: 'tool_use',
        id: 'call_1',
        name: 'get_weather',
        input: { city: 'Paris' },
        // The search + reasoning items that preceded the call ride along so the
        // next turn can replay them (stateless loop prevention, verified live).
        signature:
          'moonshot-responses-items:v1:' +
          JSON.stringify({ model: 'kimi-k3.1-pro-highspeed', items: [searchItem, reasoningItem] }),
      },
      { type: 'text', content: 'Hello' },
      {
        type: 'done',
        usage: {
          inputTokens: 6, // 10 - 4 cached
          outputTokens: 3,
          reasoningOutputTokens: 2,
          cacheReadInputTokens: 4,
          webSearchRequests: 1,
        },
        provider: {
          requestId: 'req-1',
          endpoint: 'https://api.moonshot.ai/v1/responses',
          responseId: 'resp_1',
          model: 'kimi-k3.1-pro',
        },
      },
    ])
  })

  it('events that carry nothing to forward yield keep_alive', async () => {
    ;(globalThis.fetch as ReturnType<typeof vi.fn>).mockResolvedValue(
      sseResponse([{ type: 'response.web_search_call.searching', item_id: 'ws_1' }, completed]),
    )
    const events = await run({ serverTools: [SEARCH_TOOL_MARKER] })
    expect(events.some((e) => e.type === 'keep_alive')).toBe(true)
    expect(events.at(-1)?.type).toBe('done')
  })

  it('never reports a search count when the request carried no server tool', async () => {
    // Parse-level guarantee: even if a stream somehow carried search items,
    // a request that asked for no server tool is never metered for one.
    const { parseResponsesStream } = await import('../responses.js')
    const events: ChatEvent[] = []
    for await (const e of parseResponsesStream(
      sseResponse([
        searchAdded,
        { type: 'response.output_item.done', item: searchItem },
        completed,
      ]),
      'kimi-k3.1-pro',
      { countSearches: false },
    )) {
      events.push(e)
    }
    expect(events.some((e) => e.type === 'usage')).toBe(false)
    const done = events.at(-1) as { type: string; usage: Record<string, unknown> }
    expect(done.type).toBe('done')
    expect(done.usage).not.toHaveProperty('webSearchRequests')
  })

  it('a stream cut before a terminal event is ONE sanitized error, never a done', async () => {
    ;(globalThis.fetch as ReturnType<typeof vi.fn>).mockResolvedValue(
      sseResponse([{ type: 'response.output_text.delta', item_id: 'msg_1', delta: 'partial' }]),
    )
    const events = await run({ serverTools: [SEARCH_TOOL_MARKER] })
    expect(events.filter((e) => e.type === 'error')).toHaveLength(1)
    expect(events.find((e) => e.type === 'error')).toMatchObject({
      message: 'AI service error. Please try again.',
      errorKey: 'ai.error.apiError',
    })
    expect(events.find((e) => e.type === 'done')).toBeUndefined()
  })

  it('an in-stream error event surfaces as ONE sanitized error and no done', async () => {
    ;(globalThis.fetch as ReturnType<typeof vi.fn>).mockResolvedValue(
      sseResponse([
        { type: 'response.output_text.delta', item_id: 'msg_1', delta: 'x' },
        { type: 'error', code: 'rate_limit_exceeded', message: 'Rate limit reached' },
        completed,
      ]),
    )
    const events = await run({ serverTools: [SEARCH_TOOL_MARKER] })
    expect(events.filter((e) => e.type === 'error')).toHaveLength(1)
    expect(events.find((e) => e.type === 'error')).toMatchObject({
      message: 'AI rate limit exceeded. Please try again shortly.',
    })
    expect(events.find((e) => e.type === 'done')).toBeUndefined()
  })

  it('response.failed surfaces its nested error as a sanitized event', async () => {
    ;(globalThis.fetch as ReturnType<typeof vi.fn>).mockResolvedValue(
      sseResponse([
        {
          type: 'response.failed',
          response: { error: { code: 'server_error', message: 'The server is overloaded' } },
        },
      ]),
    )
    const events = await run({ serverTools: [SEARCH_TOOL_MARKER] })
    expect(events.at(-1)).toMatchObject({
      type: 'error',
      message: 'AI service is temporarily overloaded. Please try again in a moment.',
    })
    expect(events.find((e) => e.type === 'done')).toBeUndefined()
  })

  it('response.incomplete (output limit hit) still ends with done', async () => {
    ;(globalThis.fetch as ReturnType<typeof vi.fn>).mockResolvedValue(
      sseResponse([
        { type: 'response.output_text.delta', item_id: 'msg_1', delta: 'partial' },
        {
          type: 'response.incomplete',
          response: {
            id: 'resp_2',
            model: 'kimi-k3.1-pro',
            status: 'incomplete',
            incomplete_details: { reason: 'max_output_tokens' },
            usage: { input_tokens: 5, output_tokens: 9 },
          },
        },
      ]),
    )
    const events = noKeepAlive(await run({ serverTools: [SEARCH_TOOL_MARKER], requestId: 'req-2' }))
    expect(events.at(-1)).toEqual({
      type: 'done',
      usage: { inputTokens: 5, outputTokens: 9, cacheReadInputTokens: 0 },
      provider: {
        requestId: 'req-2',
        endpoint: 'https://api.moonshot.ai/v1/responses',
        responseId: 'resp_2',
        model: 'kimi-k3.1-pro',
      },
    })
  })
})

// ---------------------------------------------------------------------------
// Non-streaming parse
// ---------------------------------------------------------------------------

describe('Responses parsing — non-streaming', () => {
  it('yields text, tool_use with the replay signature, and usage with cache split + search count', async () => {
    ;(globalThis.fetch as ReturnType<typeof vi.fn>).mockResolvedValue(
      jsonResponse(200, {
        id: 'resp_3',
        model: 'kimi-k3.1-pro',
        status: 'completed',
        store: false,
        output: [searchItem, reasoningItem, functionCallItem],
        usage: completedUsage,
      }),
    )
    const events = await run({ stream: false, serverTools: [SEARCH_TOOL_MARKER] })
    expect(events).toEqual([
      {
        type: 'tool_use',
        id: 'call_1',
        name: 'get_weather',
        input: { city: 'Paris' },
        signature:
          'moonshot-responses-items:v1:' +
          JSON.stringify({ model: 'kimi-k3.1-pro-highspeed', items: [searchItem, reasoningItem] }),
      },
      {
        type: 'done',
        usage: {
          inputTokens: 6,
          outputTokens: 3,
          reasoningOutputTokens: 2,
          cacheReadInputTokens: 4,
          webSearchRequests: 1,
        },
      },
    ])
  })

  it('counts web_search_call items but suppresses the count when no server tool was requested', () => {
    const data = {
      output: [searchItem, searchItem],
      usage: { input_tokens: 10, output_tokens: 2 },
    }
    expect([...parseResponsesNonStreaming(data, 'kimi-k3.1-pro', true)].at(-1)).toMatchObject({
      type: 'done',
      usage: { webSearchRequests: 2 },
    })
    expect([...parseResponsesNonStreaming(data, 'kimi-k3.1-pro', false)].at(-1)).toMatchObject({
      type: 'done',
      usage: { inputTokens: 10, outputTokens: 2 },
    })
  })

  it('yields text from message items', async () => {
    ;(globalThis.fetch as ReturnType<typeof vi.fn>).mockResolvedValue(
      jsonResponse(200, {
        output: [
          {
            type: 'message',
            content: [{ type: 'output_text', text: 'The headline.', annotations: [] }],
          },
        ],
        usage: { input_tokens: 100, output_tokens: 5 },
      }),
    )
    const events = await run({ stream: false, serverTools: [SEARCH_TOOL_MARKER] })
    expect(events[0]).toEqual({ type: 'text', content: 'The headline.' })
  })
})

// ---------------------------------------------------------------------------
// Two-turn replay (the stateless loop-prevention contract)
// ---------------------------------------------------------------------------

describe('replaying reasoning and search items (no re-search loop)', () => {
  const sig = (model: string, items: unknown[]): string =>
    'moonshot-responses-items:v1:' + JSON.stringify({ model, items })
  const history = (signature?: string): ChatParams['messages'] => [
    { role: 'user', content: 'search then write' },
    {
      role: 'assistant',
      content: [
        {
          type: 'tool_use',
          id: 'call_1',
          name: 'write_file',
          input: { p: 1 },
          ...(signature ? { signature } : {}),
        },
      ],
    },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_1', content: 'ok' }] },
  ]

  beforeEach(() => {
    ;(globalThis.fetch as ReturnType<typeof vi.fn>).mockResolvedValue(
      jsonResponse(200, { output: [], usage: {}, store: false }),
    )
  })

  it('attaches the reasoning + search items before the call that they preceded (streaming)', async () => {
    ;(globalThis.fetch as ReturnType<typeof vi.fn>).mockResolvedValue(
      sseResponse([
        { type: 'response.output_item.done', item: reasoningItem },
        { type: 'response.output_item.done', item: searchItem },
        {
          type: 'response.output_item.done',
          item: {
            ...functionCallItem,
            call_id: 'call_1',
            name: 'write_file',
            arguments: '{"p":1}',
          },
        },
        {
          type: 'response.output_item.done',
          item: {
            ...functionCallItem,
            id: 'fc_2',
            call_id: 'call_2',
            name: 'write_file',
            arguments: '{}',
          },
        },
        completed,
      ]),
    )
    const uses = (await run({ serverTools: [SEARCH_TOOL_MARKER] })).filter(
      (e) => e.type === 'tool_use',
    ) as Array<{ signature?: string }>
    expect(uses[0].signature).toBe(sig('kimi-k3.1-pro-highspeed', [reasoningItem, searchItem]))
    // Each item replays once: the second call carries nothing new.
    expect(uses[1].signature).toBeUndefined()
  })

  it('replays the items immediately before the rebuilt function_call (two-turn input)', async () => {
    await run({
      stream: false,
      serverTools: [SEARCH_TOOL_MARKER],
      messages: history(sig('kimi-k3.1-pro-highspeed', [reasoningItem, searchItem])),
    })
    expect(sentBody().input).toEqual([
      { role: 'user', content: [{ type: 'input_text', text: 'search then write' }] },
      reasoningItem,
      searchItem,
      { type: 'function_call', call_id: 'call_1', name: 'write_file', arguments: '{"p":1}' },
      { type: 'function_call_output', call_id: 'call_1', output: 'ok' },
    ])
  })

  it('drops another model’s reasoning but keeps its web search items', async () => {
    await run({
      stream: false,
      serverTools: [SEARCH_TOOL_MARKER],
      model: 'kimi-k3',
      messages: history(sig('kimi-k3.1-pro', [reasoningItem, searchItem])),
    })
    const input = sentBody().input as Array<{ type?: string }>
    expect(input.map((i) => i.type)).toEqual([
      undefined,
      'web_search_call',
      'function_call',
      'function_call_output',
    ])
  })

  it('ignores a signature from another provider (e.g. a Gemini thought signature)', async () => {
    await run({
      stream: false,
      serverTools: [SEARCH_TOOL_MARKER],
      messages: history('Q2lxYTEyMzQ='),
    })
    const input = sentBody().input as Array<{ type?: string }>
    expect(input.map((i) => i.type)).toEqual([undefined, 'function_call', 'function_call_output'])
  })

  it('drops an unreadable replay signature instead of failing the request', async () => {
    await run({
      stream: false,
      serverTools: [SEARCH_TOOL_MARKER],
      messages: history('moonshot-responses-items:v1:{not json'),
    })
    const input = sentBody().input as Array<{ type?: string }>
    expect(input.map((i) => i.type)).toEqual([undefined, 'function_call', 'function_call_output'])
  })
})

// ---------------------------------------------------------------------------
// Transport hardening on the Responses stream
// ---------------------------------------------------------------------------

describe('Responses stream — transport hardening', () => {
  /** A raw-reader response whose cancel/releaseLock can be spied on. */
  function rawReaderResponse(chunks: unknown[]): {
    response: Record<string, unknown>
    cancel: ReturnType<typeof vi.fn>
    releaseLock: ReturnType<typeof vi.fn>
  } {
    const encoder = new TextEncoder()
    const cancel = vi.fn().mockResolvedValue(undefined)
    const releaseLock = vi.fn()
    let i = 0
    const response = {
      ok: true,
      status: 200,
      headers: new Headers(),
      body: {
        getReader: () => ({
          read: () => {
            if (i >= chunks.length) return Promise.resolve({ done: true, value: undefined })
            const chunk = chunks[i++] as { type: string }
            return Promise.resolve({
              done: false,
              value: encoder.encode(`event: ${chunk.type}\ndata: ${JSON.stringify(chunk)}\n\n`),
            })
          },
          cancel,
          releaseLock,
        }),
      },
    }
    return { response, cancel, releaseLock }
  }

  it('cancels the response body when a mid-stream error stops the stream early', async () => {
    const { response, cancel, releaseLock } = rawReaderResponse([
      { type: 'response.output_text.delta', item_id: 'msg_1', delta: 'x' },
      { type: 'error', code: 'rate_limit_exceeded', message: 'Rate limit reached' },
    ])
    ;(globalThis.fetch as ReturnType<typeof vi.fn>).mockResolvedValue(response)

    const events = await run({ serverTools: [SEARCH_TOOL_MARKER] })

    expect(events.find((e) => e.type === 'error')).toBeDefined()
    expect(cancel).toHaveBeenCalledTimes(1)
    expect(releaseLock).toHaveBeenCalledTimes(1)
    expect(events.find((e) => e.type === 'done')).toBeUndefined()
  })

  it('the bond DEFAULT timeout firing mid-stream yields the sanitized error event', async () => {
    // No caller signal passed: the provider's own 15-minute timeout fires and
    // rejects reader.read() — the raw TimeoutError must not escape the
    // generator (same contract as the chat/completions path).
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
    const events = await run({ serverTools: [SEARCH_TOOL_MARKER] })
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      type: 'error',
      message: 'AI service error. Please try again.',
      errorKey: 'ai.error.apiError',
    })
  })

  it('rethrows the CALLER’s abort reason untouched mid-stream', async () => {
    const controller = new AbortController()
    // A read already in flight when the caller aborts must reject with the
    // abort reason — the shape a real fetch body produces.
    ;(globalThis.fetch as ReturnType<typeof vi.fn>).mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Headers(),
      body: {
        getReader: () => ({
          read: () =>
            new Promise<never>((_resolve, reject) => {
              if (controller.signal.aborted) {
                reject(controller.signal.reason)
                return
              }
              controller.signal.addEventListener('abort', () => reject(controller.signal.reason), {
                once: true,
              })
            }),
          cancel: vi.fn().mockResolvedValue(undefined),
          releaseLock: () => {},
        }),
      },
    })
    const iter = createProvider({ apiKey: 'k' }).chat({
      messages: [{ role: 'user', content: 'h' }],
      serverTools: [SEARCH_TOOL_MARKER],
      signal: controller.signal,
    })
    const draining = (async () => {
      for await (const _ of iter) {
        // drain
      }
    })()
    const expectation = expect(draining).rejects.toBe('live-caller-abort')
    controller.abort('live-caller-abort')
    await expectation
  })

  it('refuses a reply whose echoed user identity is not ours, instead of streaming it on', async () => {
    const { response } = rawReaderResponse([
      {
        type: 'response.created',
        response: {
          id: 'resp_9',
          model: 'kimi-k3.1-pro',
          status: 'in_progress',
          user: 'mol_someone_else',
        },
      },
      { type: 'response.output_text.delta', item_id: 'msg_1', delta: 'theirs' },
    ])
    ;(globalThis.fetch as ReturnType<typeof vi.fn>).mockResolvedValue(response)

    const events = await run({
      serverTools: [SEARCH_TOOL_MARKER],
      requestId: 'req-abc',
      endUserId: 'mol_ours',
    })

    expect(events.find((e) => e.type === 'error')).toMatchObject({
      type: 'error',
      errorKey: 'ai.error.apiError',
    })
    expect(events.some((e) => e.type === 'text')).toBe(false)
    expect(events.some((e) => e.type === 'done')).toBe(false)
  })

  it('refuses a reply whose echoed request id is not ours', async () => {
    const { response } = rawReaderResponse([
      {
        type: 'response.created',
        response: { id: 'resp_9', model: 'kimi-k3.1-pro', status: 'in_progress' },
        request_id: 'someone-elses-request',
      },
      { type: 'response.output_text.delta', item_id: 'msg_1', delta: 'theirs' },
    ])
    ;(globalThis.fetch as ReturnType<typeof vi.fn>).mockResolvedValue(response)

    const events = await run({ serverTools: [SEARCH_TOOL_MARKER], requestId: 'req-abc' })

    expect(events.find((e) => e.type === 'error')).toMatchObject({
      type: 'error',
      errorKey: 'ai.error.apiError',
    })
    expect(events.some((e) => e.type === 'text')).toBe(false)
  })

  it('accepts a reply whose echoed identity matches the request', async () => {
    const { response } = rawReaderResponse([
      {
        type: 'response.created',
        response: { id: 'resp_9', model: 'kimi-k3.1-pro', status: 'in_progress', user: 'mol_ours' },
        request_id: 'req-abc',
      },
      { type: 'response.output_text.delta', item_id: 'msg_1', delta: 'ours' },
      completed,
    ])
    ;(globalThis.fetch as ReturnType<typeof vi.fn>).mockResolvedValue(response)

    const events = await run({
      serverTools: [SEARCH_TOOL_MARKER],
      requestId: 'req-abc',
      endUserId: 'mol_ours',
    })

    expect(events.some((e) => e.type === 'text' && e.content === 'ours')).toBe(true)
    expect(events.at(-1)).toMatchObject({ type: 'done' })
  })
})
