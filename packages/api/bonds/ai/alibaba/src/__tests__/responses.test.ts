// Unit tests for the Alibaba Responses API transport (`src/responses.ts`) and
// the request-path decision in `provider.ts`.
//
// SSE fixtures are the event shapes recorded LIVE on 2026-12-06 against
// https://dashscope-us.aliyuncs.com/compatible-mode/v1/responses (qwen3.7-plus;
// see the module doc in responses.ts): every event arrives as an `id:N` line,
// an `event:<type>` line, an `:HTTP_STATUS/200` comment and a `data:<json>`
// line WITHOUT a space after the colon.

import { getEventListeners } from 'node:events'

const mockLogger = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
}))

vi.mock('@molecule/api-bond', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getLogger: () => mockLogger,
}))

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { ChatEvent, ChatParams } from '@molecule/api-ai'

import { createProvider } from '../provider.js'
import {
  formatResponsesInput,
  formatResponsesTools,
  parseResponsesNonStreaming,
  parseResponsesStream,
} from '../responses.js'

/**
 * A mock SSE Response whose chunks use Alibaba's live Responses wire shape:
 * `event:<type>` + `data:<json>` with NO space after the colon.
 */
function sseResponse(events: unknown[]): Response {
  const encoder = new TextEncoder()
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      events.forEach((event, index) => {
        const type = (event as { type: string }).type
        controller.enqueue(encoder.encode(`id:${index + 1}\nevent:${type}\n:HTTP_STATUS/200\n`))
        controller.enqueue(encoder.encode(`data:${JSON.stringify(event)}\n\n`))
      })
      controller.close()
    },
  })
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

/** Run one chat() call and collect its events. */
async function run(params: Partial<ChatParams>, config = {}): Promise<ChatEvent[]> {
  const provider = createProvider({ apiKey: 'k', ...config })
  const events: ChatEvent[] = []
  for await (const event of provider.chat({
    messages: [{ role: 'user', content: 'hi' }],
    ...params,
  })) {
    events.push(event)
  }
  return events
}

/** The JSON body of the first fetch call. */
function sentBody(call = 0): Record<string, unknown> {
  const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
  return JSON.parse((fetch.mock.calls[call][1] as RequestInit).body as string)
}

const WEATHER_TOOL: ChatParams['tools'] = [
  {
    name: 'get_weather',
    description: 'Get the current weather for a city',
    parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
    execute: async () => ({}),
  },
]

// --- Live-recorded event shapes (qwen3.7-plus, 2026-12-06) -----------------

const created = {
  sequence_number: 0,
  type: 'response.created',
  response: {
    tool_usage: {},
    model: 'qwen3.7-plus',
    id: 'resp_584238e8-0447-911f-86ef-e02ca1294bf2',
    object: 'response',
    status: 'queued',
    tools: [{ type: 'web_search' }],
  },
}

const reasoningAdded = {
  sequence_number: 2,
  item: { summary: [], id: 'rs_1', type: 'reasoning', status: 'in_progress' },
  output_index: 0,
  type: 'response.output_item.added',
}

const reasoningDelta = {
  sequence_number: 3,
  delta: 'I should search first.',
  output_index: 0,
  type: 'response.reasoning_text.delta',
  content_index: 0,
  item_id: 'rs_1',
}

const reasoningDone = {
  sequence_number: 132,
  item: {
    summary: [{ type: 'summary_text', text: 'I should search first.' }],
    id: 'rs_1',
    type: 'reasoning',
    status: 'completed',
  },
  output_index: 0,
  type: 'response.output_item.done',
}

const searchAdded = {
  sequence_number: 133,
  item: {
    action: { type: 'search', queries: ['AI news this week'] },
    id: 'ws_1',
    type: 'web_search_call',
    status: 'in_progress',
  },
  output_index: 1,
  type: 'response.output_item.added',
}

const searchCompleted = {
  sequence_number: 136,
  output_index: 1,
  type: 'response.web_search_call.completed',
  item_id: 'ws_1',
}

const searchDone = {
  sequence_number: 137,
  item: {
    action: {
      type: 'search',
      queries: ['AI news this week'],
      query: 'AI news this week',
      sources: [{ type: 'url', url: 'https://example.com/news' }],
    },
    id: 'ws_1',
    type: 'web_search_call',
    status: 'completed',
  },
  output_index: 1,
  type: 'response.output_item.done',
}

const callAdded = {
  sequence_number: 140,
  item: {
    name: 'get_weather',
    arguments: '',
    id: 'fc_1',
    type: 'function_call',
    call_id: 'call_x',
    status: 'in_progress',
  },
  output_index: 2,
  type: 'response.output_item.added',
}

const callArgsDelta = {
  sequence_number: 141,
  delta: '{"city":',
  output_index: 2,
  type: 'response.function_call_arguments.delta',
  content_index: 0,
  item_id: 'fc_1',
}

const callArgsDelta2 = {
  sequence_number: 142,
  delta: '"Tokyo"}',
  output_index: 2,
  type: 'response.function_call_arguments.delta',
  content_index: 0,
  item_id: 'fc_1',
}

const callArgsDone = {
  sequence_number: 143,
  arguments: '{"city": "Tokyo"}',
  output_index: 2,
  type: 'response.function_call_arguments.done',
  content_index: 0,
  item_id: 'fc_1',
}

const callDone = {
  sequence_number: 144,
  item: {
    name: 'get_weather',
    arguments: '{"city": "Tokyo"}',
    id: 'fc_1',
    type: 'function_call',
    call_id: 'call_x',
    status: 'completed',
  },
  output_index: 2,
  type: 'response.output_item.done',
}

const messageAdded = {
  sequence_number: 266,
  output_index: 3,
  type: 'response.content_part.added',
  content_index: 0,
  item_id: 'msg_1',
  part: { annotations: [], text: '', type: 'output_text', logprobs: [] },
}

const textDelta = {
  sequence_number: 267,
  content_index: 0,
  item_id: 'msg_1',
  delta: 'Sunny, 18C.',
  output_index: 3,
  type: 'response.output_text.delta',
  logprobs: [],
}

const messageDone = {
  sequence_number: 279,
  output_index: 3,
  type: 'response.output_item.done',
  item: {
    id: 'msg_1',
    role: 'assistant',
    type: 'message',
    status: 'completed',
    content: [
      {
        annotations: [],
        text: 'Sunny, 18C.',
        type: 'output_text',
        logprobs: [],
      },
    ],
  },
}

const usage = {
  input_tokens: 10,
  input_tokens_details: { cache_write_tokens: 0, cached_tokens: 2 },
  output_tokens: 3,
  output_tokens_details: { reasoning_tokens: 1 },
  total_tokens: 13,
  x_tools: { web_search: { count: 1 } },
}

const completedWithSearch = {
  sequence_number: 281,
  type: 'response.completed',
  response: {
    tool_usage: { web_search: { num_requests: 1 } },
    usage,
    id: 'resp_584238e8-0447-911f-86ef-e02ca1294bf2',
    model: 'qwen3.7-plus',
    object: 'response',
    status: 'completed',
  },
}

/** The live refusal the US host answers for models it does not serve on Responses (qwen3.8-flash / qwen4-max, 2026-12-06). */
const responseFailed = {
  sequence_number: 0,
  type: 'response.failed',
  response: {
    output: [],
    tool_choice: 'auto',
    model: 'qwen3.8-flash',
    id: 'resp_5eb61cef-093e-9027-b522-978bcc2e6877',
    error: { message: 'No API-key provided.', code: 'server_error' },
    tools: [],
    object: 'response',
    status: 'failed',
  },
}

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn())
})

afterEach(() => {
  vi.unstubAllGlobals()
  mockLogger.warn.mockClear()
  mockLogger.error.mockClear()
})

// ---------------------------------------------------------------------------

describe('endpoint selection (server tools decide the path)', () => {
  const responsesOk = (): Response => jsonResponse(200, { output: [], usage: {}, tool_usage: {} })

  it('routes a request WITH server tools on the default host to /v1/responses', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(responsesOk())
    await run({ stream: false, serverTools: [{ type: 'web_search', name: 'web_search' }] })
    expect(fetch.mock.calls[0][0]).toBe(
      'https://dashscope-us.aliyuncs.com/compatible-mode/v1/responses',
    )
  })

  it('routes server tools to /v1/responses on the mainland host too', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(responsesOk())
    await run(
      { stream: false, serverTools: [{ type: 'web_search', name: 'web_search' }] },
      { baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode' },
    )
    expect(fetch.mock.calls[0][0]).toBe(
      'https://dashscope.aliyuncs.com/compatible-mode/v1/responses',
    )
  })

  it('routes server tools to /v1/responses on the documented Singapore and Hong Kong hosts', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(responsesOk())
    await run(
      { stream: false, serverTools: [{ type: 'web_search', name: 'web_search' }] },
      { baseUrl: 'https://dashscope-intl.aliyuncs.com/compatible-mode' },
    )
    expect(fetch.mock.calls[0][0]).toBe(
      'https://dashscope-intl.aliyuncs.com/compatible-mode/v1/responses',
    )
    await run(
      { stream: false, serverTools: [{ type: 'web_search', name: 'web_search' }] },
      { baseUrl: 'https://cn-hongkong.dashscope.aliyuncs.com/compatible-mode' },
    )
    expect(fetch.mock.calls[1][0]).toBe(
      'https://cn-hongkong.dashscope.aliyuncs.com/compatible-mode/v1/responses',
    )
  })

  it('routes server tools to /v1/responses on a workspace-dedicated maas host', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(responsesOk())
    await run(
      { stream: false, serverTools: [{ type: 'web_search', name: 'web_search' }] },
      { baseUrl: 'https://ws-abc123.us-east-1.maas.aliyuncs.com/compatible-mode' },
    )
    expect(fetch.mock.calls[0][0]).toBe(
      'https://ws-abc123.us-east-1.maas.aliyuncs.com/compatible-mode/v1/responses',
    )
  })

  it('keeps a request WITHOUT server tools on chat/completions — URL and body byte-identical to before', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(
      jsonResponse(200, { choices: [{ message: { content: 'h' } }], usage: {} }),
    )
    await run({ stream: false })
    expect(fetch.mock.calls[0][0]).toBe(
      'https://dashscope-us.aliyuncs.com/compatible-mode/v1/chat/completions',
    )
    // The exact body the chat-completions path has always built for this
    // request — any change here breaks byte-identical compatibility.
    expect(sentBody()).toEqual({
      model: 'qwen4-max',
      max_completion_tokens: 4096,
      messages: [{ role: 'user', content: 'hi' }],
      stream: false,
    })
  })

  it('keeps a streaming request WITHOUT server tools on chat/completions unchanged', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(
      jsonResponse(200, { choices: [{ message: { content: 'h' } }], usage: {} }),
    )
    await run({ stream: true })
    expect(fetch.mock.calls[0][0]).toBe(
      'https://dashscope-us.aliyuncs.com/compatible-mode/v1/chat/completions',
    )
    expect(sentBody()).toEqual({
      model: 'qwen4-max',
      max_completion_tokens: 4096,
      messages: [{ role: 'user', content: 'hi' }],
      stream: true,
      stream_options: { include_usage: true },
    })
  })
})

describe('server tools on non-official hosts', () => {
  it('keeps them on chat/completions, drops the server tool with one warning, keeps function tools', async () => {
    // DeepInfra-style re-host: a non-DashScope baseUrl. The `{type:'web_search'}`
    // marker forwarded verbatim is rejected there with 400 "'function' is a
    // required property" — so the abstract marker must not ride along.
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(
      jsonResponse(200, { choices: [{ message: { content: 'h' } }], usage: {} }),
    )
    await run(
      {
        stream: false,
        tools: WEATHER_TOOL,
        serverTools: [{ type: 'web_search', name: 'web_search' }],
      },
      { baseUrl: 'https://api.deepinfra.com/v1/openai', completionsPath: '/chat/completions' },
    )
    expect(fetch.mock.calls[0][0]).toBe('https://api.deepinfra.com/v1/openai/chat/completions')
    const body = sentBody()
    expect(body.tools).toEqual([
      {
        type: 'function',
        function: {
          name: 'get_weather',
          description: 'Get the current weather for a city',
          parameters: {
            type: 'object',
            properties: { city: { type: 'string' } },
            required: ['city'],
          },
        },
      },
    ])
    expect(JSON.stringify(body)).not.toContain('web_search')
    expect(mockLogger.warn).toHaveBeenCalledTimes(1)
  })
})

describe('Responses request shape', () => {
  beforeEach(() => {
    ;(globalThis.fetch as ReturnType<typeof vi.fn>).mockResolvedValue(
      jsonResponse(200, { output: [], usage: {}, tool_usage: {} }),
    )
  })

  it('sends system as instructions, max_output_tokens, store:false, reasoning.effort, user', async () => {
    await run({
      stream: false,
      system: 'be terse',
      model: 'qwen3.7-plus',
      maxTokens: 999,
      thinking: { type: 'enabled', budgetTokens: 1024, effort: 'high' },
      endUserId: 'hash-1',
      serverTools: [{ type: 'web_search', name: 'web_search' }],
    })
    const body = sentBody()
    expect(body).toMatchObject({
      model: 'qwen3.7-plus',
      instructions: 'be terse',
      max_output_tokens: 999,
      store: false,
      reasoning: { effort: 'high' },
      user: 'hash-1',
      input: [{ role: 'user', content: 'hi' }],
    })
    expect(body).not.toHaveProperty('messages')
    expect(body).not.toHaveProperty('max_completion_tokens')
    // `include` is IGNORED by Alibaba (verified live 2026-12-06: accepted but
    // reasoning items never carry encrypted_content) — it must not be sent.
    expect(body).not.toHaveProperty('include')
  })

  describe('system-role input delivery', () => {
    it('delivers a system-role message as a system input item in place when no system parameter is given', async () => {
      await run({
        stream: false,
        messages: [
          { role: 'system', content: 'Answer with one word.' },
          { role: 'user', content: 'hello' },
        ],
        serverTools: [{ type: 'web_search', name: 'web_search' }],
      })
      const body = sentBody()
      expect(body.instructions).toBeUndefined()
      expect(body.input).toEqual([
        { role: 'system', content: 'Answer with one word.' },
        { role: 'user', content: 'hello' },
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
        serverTools: [{ type: 'web_search', name: 'web_search' }],
      })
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

  it('omits the reasoning field when thinking carries no provider-native effort', async () => {
    await run({
      stream: false,
      thinking: { type: 'enabled', budgetTokens: 8192 },
      serverTools: [{ type: 'web_search', name: 'web_search' }],
    })
    // Alibaba's Responses API has no thinking_budget; the model's own default
    // applies, exactly like the OpenAI bond's Responses path.
    expect(sentBody()).not.toHaveProperty('reasoning')
  })

  it('sends extraBody as the request-body BASE — structural fields still win', async () => {
    await run({
      stream: false,
      serverTools: [{ type: 'web_search', name: 'web_search' }],
      extraBody: { top_p: 0.9, model: 'caller-model', store: true, max_output_tokens: 1 },
    })
    const body = sentBody()
    expect(body.top_p).toBe(0.9)
    expect(body.model).toBe('qwen4-max')
    expect(body.store).toBe(false)
    expect(body.max_output_tokens).toBe(4096)
  })

  it('sends flat non-strict function tools plus server tools with the name dropped', async () => {
    await run({
      stream: false,
      tools: WEATHER_TOOL,
      serverTools: [{ type: 'web_search', name: 'web_search' }],
      toolChoice: { type: 'tool', name: 'get_weather' },
    })
    const body = sentBody()
    expect(body.tools).toEqual([
      {
        type: 'function',
        name: 'get_weather',
        description: 'Get the current weather for a city',
        parameters: {
          type: 'object',
          properties: { city: { type: 'string' } },
          required: ['city'],
        },
        strict: false,
      },
      { type: 'web_search' },
    ])
    expect(body.tool_choice).toEqual({ type: 'function', name: 'get_weather' })
  })

  it("maps toolChoice 'required' verbatim", async () => {
    await run({
      stream: false,
      tools: WEATHER_TOOL,
      serverTools: [{ type: 'web_search', name: 'web_search' }],
      toolChoice: 'required',
    })
    expect(sentBody().tool_choice).toBe('required')
  })

  it('replays tool_use / tool_result as function_call / function_call_output items in block order', async () => {
    await run({
      stream: false,
      serverTools: [{ type: 'web_search', name: 'web_search' }],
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
      { role: 'user', content: 'weather?' },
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

  it('sends images as input_image data URLs and attachments as visible text placeholders', async () => {
    await run({
      stream: false,
      serverTools: [{ type: 'web_search', name: 'web_search' }],
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'what is this' },
            { type: 'image', mediaType: 'image/png', data: 'AAA' },
            { type: 'audio', mediaType: 'audio/wav', data: 'RAW' },
          ],
        },
      ],
    })
    expect(sentBody().input).toEqual([
      {
        role: 'user',
        content: [
          { type: 'input_text', text: 'what is this' },
          { type: 'input_image', image_url: 'data:image/png;base64,AAA' },
          {
            type: 'input_text',
            text: '[Audio attachment (audio/wav) — not supported by this provider]',
          },
        ],
      },
    ])
  })
})

describe('formatResponsesTools / formatResponsesInput units', () => {
  it('drops only the abstract name field from server tools; other config passes through', () => {
    expect(
      formatResponsesTools(
        [],
        [
          { type: 'web_search', name: 'web_search' },
          { type: 'web_search', name: 'web_search', search_options: { count: 3 } } as never,
        ],
      ),
    ).toEqual([{ type: 'web_search' }, { type: 'web_search', search_options: { count: 3 } }])
  })

  it('collects consecutive text parts into one message item', () => {
    expect(
      formatResponsesInput(
        [
          {
            role: 'user',
            content: [
              { type: 'text', text: 'a' },
              { type: 'text', text: 'b' },
            ],
          },
        ],
        'qwen3.7-plus',
      ),
    ).toEqual([
      {
        role: 'user',
        content: [
          { type: 'input_text', text: 'a' },
          { type: 'input_text', text: 'b' },
        ],
      },
    ])
  })
})

describe('Responses streaming parse (live event shapes)', () => {
  it('answers a response with no body with the noResponseBody error event', async () => {
    const response = {
      ok: true,
      status: 200,
      headers: new Headers(),
      body: null,
    } as unknown as Response
    const events: ChatEvent[] = []
    for await (const event of parseResponsesStream(response, 'qwen3.7-plus')) events.push(event)
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ type: 'error', errorKey: 'ai.error.noResponseBody' })
  })

  it('yields thinking, text, tool progress and the terminal usage with the vendor search count', async () => {
    ;(globalThis.fetch as ReturnType<typeof vi.fn>).mockResolvedValue(
      sseResponse([
        created,
        reasoningAdded,
        reasoningDelta,
        reasoningDone,
        searchAdded,
        searchCompleted,
        searchDone,
        callAdded,
        callArgsDelta,
        callArgsDelta2,
        callArgsDone,
        callDone,
        {
          sequence_number: 265,
          item: {
            id: 'msg_1',
            role: 'assistant',
            type: 'message',
            content: [],
            status: 'in_progress',
          },
          output_index: 3,
          type: 'response.output_item.added',
        },
        messageAdded,
        textDelta,
        messageDone,
        completedWithSearch,
      ]),
    )
    const events = await run({
      requestId: 'req-test',
      serverTools: [{ type: 'web_search', name: 'web_search' }],
    })
    const meaningful = events.filter((e) => e.type !== 'keep_alive')
    expect(meaningful).toEqual([
      { type: 'thinking', content: 'I should search first.' },
      // Search start snapshots usage so a turn cut mid-search still meters it.
      {
        type: 'usage',
        usage: { inputTokens: 0, outputTokens: 0, webSearchRequests: 1 },
      },
      { type: 'tool_use_start', id: 'call_x', name: 'get_weather' },
      { type: 'tool_input_delta', id: 'call_x', chars: 8, text: '{"city":' },
      { type: 'tool_input_delta', id: 'call_x', chars: 8, text: '"Tokyo"}' },
      {
        type: 'tool_use',
        id: 'call_x',
        name: 'get_weather',
        input: { city: 'Tokyo' },
        // The reasoning + search items that preceded the call ride along for
        // stateless replay (see the replay tests below).
        signature:
          'alibaba-responses-items:v1:' +
          JSON.stringify({
            model: 'qwen4-max',
            items: [reasoningDone.item, searchDone.item],
          }),
      },
      { type: 'text', content: 'Sunny, 18C.' },
      {
        type: 'done',
        usage: {
          inputTokens: 8,
          outputTokens: 3,
          reasoningOutputTokens: 1,
          cacheReadInputTokens: 2,
          webSearchRequests: 1,
        },
        provider: {
          requestId: 'req-test',
          endpoint: 'https://dashscope-us.aliyuncs.com/compatible-mode/v1/responses',
          responseId: 'resp_584238e8-0447-911f-86ef-e02ca1294bf2',
          model: 'qwen3.7-plus',
        },
      },
    ])
  })

  it('reports no webSearchRequests when the request carried no server tool', async () => {
    // Parser-level guard: even if a response oddly reported a search count,
    // a request without server tools must never be metered for one.
    const events: ChatEvent[] = []
    for await (const event of parseResponsesNonStreaming(
      {
        output: [{ type: 'message', content: [{ type: 'output_text', text: 'hi' }] }],
        usage: { input_tokens: 5, output_tokens: 2, x_tools: { web_search: { count: 1 } } },
        tool_usage: { web_search: { num_requests: 1 } },
      },
      'qwen3.7-plus',
      false,
    )) {
      events.push(event)
    }
    expect(events.at(-1)).toEqual({
      type: 'done',
      usage: { inputTokens: 5, outputTokens: 2, cacheReadInputTokens: 0 },
    })
  })

  it('falls back to the counted web_search_call items when the vendor reports no count field', async () => {
    const events: ChatEvent[] = []
    for await (const event of parseResponsesNonStreaming(
      {
        output: [
          { type: 'web_search_call', status: 'completed', action: { type: 'search' } },
          { type: 'web_search_call', status: 'completed', action: { type: 'search' } },
          { type: 'message', content: [{ type: 'output_text', text: 'found' }] },
        ],
        usage: { input_tokens: 10, output_tokens: 2 },
      },
      'qwen3.7-plus',
      true,
    )) {
      events.push(event)
    }
    expect(events.at(-1)).toMatchObject({
      type: 'done',
      usage: { webSearchRequests: 2 },
    })
  })

  it('surfaces an in-stream response.failed as the sanitized error event and never a done', async () => {
    // The exact stream the US host answers today for qwen3.8-flash / qwen4-max
    // (HTTP 200, then response.failed "No API-key provided.").
    ;(globalThis.fetch as ReturnType<typeof vi.fn>).mockResolvedValue(sseResponse([responseFailed]))
    const events = await run({
      serverTools: [{ type: 'web_search', name: 'web_search' }],
    })
    const meaningful = events.filter((e) => e.type !== 'keep_alive')
    expect(meaningful).toHaveLength(1)
    expect(meaningful[0]).toMatchObject({
      type: 'error',
      message: 'AI service error. Please try again.',
      errorKey: 'ai.error.apiError',
    })
    expect(events.some((e) => e.type === 'done')).toBe(false)
  })

  it('treats a stream cut without a terminal event as a truncated turn: one sanitized error, no done', async () => {
    ;(globalThis.fetch as ReturnType<typeof vi.fn>).mockResolvedValue(
      sseResponse([{ ...textDelta, sequence_number: 1 }]),
    )
    const events = await run({
      serverTools: [{ type: 'web_search', name: 'web_search' }],
    })
    expect(events.some((e) => e.type === 'text')).toBe(true)
    const errors = events.filter((e) => e.type === 'error')
    expect(errors).toHaveLength(1)
    expect(errors[0]).toMatchObject({ errorKey: 'ai.error.apiError' })
    expect(events.some((e) => e.type === 'done')).toBe(false)
  })

  it('yields keep_alive for events that carry nothing to forward', async () => {
    ;(globalThis.fetch as ReturnType<typeof vi.fn>).mockResolvedValue(
      sseResponse([
        {
          sequence_number: 134,
          output_index: 1,
          type: 'response.web_search_call.in_progress',
          item_id: 'ws_1',
        },
        {
          sequence_number: 135,
          output_index: 1,
          type: 'response.web_search_call.searching',
          item_id: 'ws_1',
        },
        {
          ...completedWithSearch,
          response: {
            ...completedWithSearch.response,
            tool_usage: {},
            usage: {
              input_tokens: 10,
              input_tokens_details: { cache_write_tokens: 0, cached_tokens: 2 },
              output_tokens: 3,
              output_tokens_details: { reasoning_tokens: 1 },
              total_tokens: 13,
            },
          },
        },
      ]),
    )
    const events = await run({
      serverTools: [{ type: 'web_search', name: 'web_search' }],
    })
    expect(events.some((e) => e.type === 'keep_alive')).toBe(true)
    // The silent search-progress events must not fabricate a search count:
    // this request's terminal usage carried none, so none is reported.
    expect(events.at(-1)).toMatchObject({ type: 'done' })
    expect(
      (events.at(-1) as { usage: { webSearchRequests?: number } }).usage.webSearchRequests,
    ).toBeUndefined()
  })

  it('carries the token counts a stream already reported into a later search snapshot', async () => {
    // The usage snapshot is the consumer's latest snapshot — booked as-is when
    // a stream is cut. Once the stream has reported real token counts, a later
    // search start must carry them forward, never overwrite them with zeros.
    ;(globalThis.fetch as ReturnType<typeof vi.fn>).mockResolvedValue(
      sseResponse([completedWithSearch, searchAdded]),
    )
    const events = await run({
      serverTools: [{ type: 'web_search', name: 'web_search' }],
    })
    expect(events.find((e) => e.type === 'usage')).toEqual({
      type: 'usage',
      usage: {
        inputTokens: 8,
        outputTokens: 3,
        reasoningOutputTokens: 1,
        cacheReadInputTokens: 2,
        webSearchRequests: 1,
      },
    })
    expect(events.at(-1)).toMatchObject({ type: 'done' })
  })
})

describe('Responses non-streaming parse', () => {
  it('yields thinking, tool_use, text and the vendor-reported search count in output-item order', async () => {
    const searchItem = {
      type: 'web_search_call',
      status: 'completed',
      action: { type: 'search', sources: [] },
    }
    ;(globalThis.fetch as ReturnType<typeof vi.fn>).mockResolvedValue(
      jsonResponse(200, {
        id: 'resp_1',
        model: 'qwen3.7-plus',
        status: 'completed',
        output: [
          reasoningDone.item,
          searchItem,
          {
            type: 'function_call',
            call_id: 'call_1',
            name: 'get_weather',
            arguments: '{"city":"Tokyo"}',
            id: 'fc_1',
            status: 'completed',
          },
          messageDone.item,
        ],
        usage,
        tool_usage: { web_search: { num_requests: 1 } },
      }),
    )
    const events = await run({
      stream: false,
      model: 'qwen3.7-plus',
      serverTools: [{ type: 'web_search', name: 'web_search' }],
    })
    expect(events).toEqual([
      { type: 'thinking', content: 'I should search first.' },
      {
        type: 'tool_use',
        id: 'call_1',
        name: 'get_weather',
        input: { city: 'Tokyo' },
        // Both the reasoning and the search item that preceded the call ride
        // along for stateless replay.
        signature:
          'alibaba-responses-items:v1:' +
          JSON.stringify({
            model: 'qwen3.7-plus',
            items: [reasoningDone.item, searchItem],
          }),
      },
      { type: 'text', content: 'Sunny, 18C.' },
      {
        type: 'done',
        usage: {
          inputTokens: 8,
          outputTokens: 3,
          reasoningOutputTokens: 1,
          cacheReadInputTokens: 2,
          webSearchRequests: 1,
        },
      },
    ])
  })

  it('parses malformed function-call arguments to an empty input instead of throwing', async () => {
    ;(globalThis.fetch as ReturnType<typeof vi.fn>).mockResolvedValue(
      jsonResponse(200, {
        output: [{ type: 'function_call', call_id: 'call_bad', name: 'w', arguments: '{oops' }],
        usage: { input_tokens: 1, output_tokens: 1 },
        tool_usage: {},
      }),
    )
    const events = await run({
      stream: false,
      serverTools: [{ type: 'web_search', name: 'web_search' }],
    })
    expect(events.find((e) => e.type === 'tool_use')).toMatchObject({
      type: 'tool_use',
      id: 'call_bad',
      name: 'w',
      input: {},
    })
  })
})

describe('replaying reasoning and web search items (no re-search loop)', () => {
  const reasoning = reasoningDone.item
  const search = searchDone.item
  const sig = (model: string, items: unknown[]): string =>
    'alibaba-responses-items:v1:' + JSON.stringify({ model, items })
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
      jsonResponse(200, { output: [], usage: {}, tool_usage: {} }),
    )
  })

  it('streaming: attaches the reasoning + search items before the function call they preceded', async () => {
    ;(globalThis.fetch as ReturnType<typeof vi.fn>).mockResolvedValue(
      sseResponse([
        created,
        {
          sequence_number: 2,
          item: reasoning,
          output_index: 0,
          type: 'response.output_item.done',
        },
        {
          sequence_number: 3,
          item: search,
          output_index: 1,
          type: 'response.output_item.done',
        },
        {
          sequence_number: 4,
          item: {
            id: 'fc_1',
            type: 'function_call',
            call_id: 'call_1',
            name: 'w',
            arguments: '{}',
            status: 'completed',
          },
          output_index: 2,
          type: 'response.output_item.done',
        },
        {
          sequence_number: 5,
          item: {
            id: 'fc_2',
            type: 'function_call',
            call_id: 'call_2',
            name: 'w',
            arguments: '{}',
            status: 'completed',
          },
          output_index: 3,
          type: 'response.output_item.done',
        },
        { ...completedWithSearch, response: { ...completedWithSearch.response, tool_usage: {} } },
      ]),
    )
    const uses = (
      await run({
        model: 'qwen3.7-plus',
        serverTools: [{ type: 'web_search', name: 'web_search' }],
      })
    ).filter((e) => e.type === 'tool_use') as Array<{ signature?: string }>
    expect(uses[0].signature).toBe(sig('qwen3.7-plus', [reasoning, search]))
    // Each item replays once: the second call carries nothing new.
    expect(uses[1].signature).toBeUndefined()
  })

  it('replays the items immediately before the rebuilt function_call', async () => {
    await run({
      stream: false,
      model: 'qwen3.7-plus',
      serverTools: [{ type: 'web_search', name: 'web_search' }],
      messages: history(sig('qwen3.7-plus', [reasoning, search])),
    })
    expect(sentBody().input).toEqual([
      { role: 'user', content: 'search then write' },
      reasoning,
      search,
      { type: 'function_call', call_id: 'call_1', name: 'write_file', arguments: '{"p":1}' },
      { type: 'function_call_output', call_id: 'call_1', output: 'ok' },
    ])
  })

  it('drops another model’s reasoning but keeps its web search items', async () => {
    await run({
      stream: false,
      model: 'qwen-plus',
      serverTools: [{ type: 'web_search', name: 'web_search' }],
      messages: history(sig('qwen3.7-plus', [reasoning, search])),
    })
    const input = sentBody().input as Array<{ type?: string }>
    expect(input.map((i) => i.type)).toEqual([
      undefined,
      'web_search_call',
      'function_call',
      'function_call_output',
    ])
  })

  it('ignores a signature from another provider and drops an unreadable one', async () => {
    await run({
      stream: false,
      serverTools: [{ type: 'web_search', name: 'web_search' }],
      messages: history('Q2lxYTEyMzQ='),
    })
    let input = sentBody().input as Array<{ type?: string }>
    expect(input.map((i) => i.type)).toEqual([undefined, 'function_call', 'function_call_output'])

    await run({
      stream: false,
      serverTools: [{ type: 'web_search', name: 'web_search' }],
      messages: history('alibaba-responses-items:v1:{not json'),
    })
    input = sentBody().input as Array<{ type?: string }>
    expect(input.map((i) => i.type)).toEqual([undefined, 'function_call', 'function_call_output'])
  })
})

describe('Responses stream — transport hardening', () => {
  /** A mock streaming Response with cancel/releaseLock spies, for early-exit cleanup assertions. */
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
              value: encoder.encode(`event:${chunk.type}\ndata:${JSON.stringify(chunk)}\n\n`),
            })
          },
          cancel,
          releaseLock,
        }),
      },
    }
    return { response, cancel, releaseLock }
  }

  it('cancels the response body when a mid-stream error event stops the stream early', async () => {
    const { response, cancel, releaseLock } = rawReaderResponse([
      { ...textDelta, sequence_number: 1 },
      responseFailed,
    ])
    ;(globalThis.fetch as ReturnType<typeof vi.fn>).mockResolvedValue(response)

    const events = await run({
      serverTools: [{ type: 'web_search', name: 'web_search' }],
    })

    expect(events.find((e) => e.type === 'error')).toBeDefined()
    expect(cancel).toHaveBeenCalledTimes(1)
    expect(releaseLock).toHaveBeenCalledTimes(1)
    expect(events.some((e) => e.type === 'done')).toBe(false)
  })

  it('rethrows the CALLER’s abort mid-stream instead of an error event', async () => {
    const controller = new AbortController()
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Headers(),
      body: {
        getReader: () => ({
          read: () => {
            controller.abort()
            return Promise.reject(new DOMException('This operation was aborted', 'AbortError'))
          },
          releaseLock: () => {},
        }),
      },
    })
    await expect(
      run({
        serverTools: [{ type: 'web_search', name: 'web_search' }],
        signal: controller.signal,
      }),
    ).rejects.toThrow()
  })

  it('answers the bond’s own mid-stream timeout with the sanitized error event', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Headers(),
      body: {
        getReader: () => ({
          read: () =>
            Promise.reject(
              new DOMException('The operation was aborted due to timeout', 'TimeoutError'),
            ),
          releaseLock: () => {},
        }),
      },
    })
    const events = await run({
      serverTools: [{ type: 'web_search', name: 'web_search' }],
    })
    expect(events.find((e) => e.type === 'error')).toMatchObject({
      type: 'error',
      message: 'AI service error. Please try again.',
      errorKey: 'ai.error.apiError',
    })
    expect(events.some((e) => e.type === 'done')).toBe(false)
  })

  it('refuses a reply whose echoed user identity is not ours, instead of streaming it on', async () => {
    // Defensive: Alibaba echoes no identity fields today (verified live
    // 2026-12-06), but if a host ever echoes one it must be checked — a reply
    // carrying somebody else's identity is not ours to stream on.
    const { response } = rawReaderResponse([
      { ...created, response: { ...created.response, user: 'mol_someone_else' } },
      { ...textDelta, sequence_number: 1 },
    ])
    ;(globalThis.fetch as ReturnType<typeof vi.fn>).mockResolvedValue(response)

    const events = await run({
      requestId: 'req-abc',
      endUserId: 'mol_ours',
      serverTools: [{ type: 'web_search', name: 'web_search' }],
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
      { ...created, request_id: 'someone-elses-request' },
      { ...textDelta, sequence_number: 1 },
    ])
    ;(globalThis.fetch as ReturnType<typeof vi.fn>).mockResolvedValue(response)

    const events = await run({
      requestId: 'req-abc',
      serverTools: [{ type: 'web_search', name: 'web_search' }],
    })

    expect(events.find((e) => e.type === 'error')).toMatchObject({
      type: 'error',
      errorKey: 'ai.error.apiError',
    })
    expect(events.some((e) => e.type === 'text')).toBe(false)
  })

  it('accepts a reply whose echoed identity matches the request', async () => {
    const { response } = rawReaderResponse([
      { ...created, response: { ...created.response, user: 'mol_ours' }, request_id: 'req-abc' },
      { ...textDelta, sequence_number: 1 },
      completedWithSearch,
    ])
    ;(globalThis.fetch as ReturnType<typeof vi.fn>).mockResolvedValue(response)

    const events = await run({
      requestId: 'req-abc',
      endUserId: 'mol_ours',
      serverTools: [{ type: 'web_search', name: 'web_search' }],
    })

    expect(events.some((e) => e.type === 'text' && e.content === 'Sunny, 18C.')).toBe(true)
    expect(events.at(-1)).toMatchObject({ type: 'done' })
  })

  it('drops the mid-stream abort listener when the stream completes, so a reused caller signal accumulates none', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(
      sseResponse([{ ...textDelta, sequence_number: 1 }, completedWithSearch]),
    )
    const controller = new AbortController()
    const events = await run({
      serverTools: [{ type: 'web_search', name: 'web_search' }],
      signal: controller.signal,
    })
    expect(events.at(-1)).toMatchObject({ type: 'done' })
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0)
  })
})

describe('Responses path — HTTP-level failures', () => {
  it('answers the 403 model refusal with the sanitized error event (no retry, no throw)', async () => {
    // Live 2026-12-06: the US host refuses qwen3.8-flash/qwen4-max on
    // /v1/responses with 403 {"code":"PERMISSION_DENIED","message":"No API-key provided."}.
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(
      jsonResponse(403, {
        request_id: 'r1',
        code: 'PERMISSION_DENIED',
        message: 'No API-key provided.',
      }),
    )
    const events = await run({
      stream: false,
      model: 'qwen3.8-flash',
      serverTools: [{ type: 'web_search', name: 'web_search' }],
    })
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      type: 'error',
      message: 'AI service error. Please try again.',
      errorKey: 'ai.error.apiError',
    })
    // The refusal text must reach server logs, not the client message.
    expect(events[0].message).not.toContain('API-key')
    expect(mockLogger.error).toHaveBeenCalled()
  })

  it('yields the sanitized error event when the responses request fails before a response arrives', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockRejectedValue(new TypeError('fetch failed'))
    const events = await run({
      serverTools: [{ type: 'web_search', name: 'web_search' }],
    })
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      type: 'error',
      message: 'AI service error. Please try again.',
      errorKey: 'ai.error.apiError',
    })
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('a non-JSON 2xx body on the responses path yields the error event, not a thrown SyntaxError', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(new Response('<html>proxy interstitial</html>', { status: 200 }))
    const events = await run({
      stream: false,
      serverTools: [{ type: 'web_search', name: 'web_search' }],
    })
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      type: 'error',
      errorKey: 'ai.error.apiError',
    })
  })
})
