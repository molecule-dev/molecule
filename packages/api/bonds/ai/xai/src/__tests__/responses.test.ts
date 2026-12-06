/**
 * Unit tests for the Responses API transport (`/v1/responses`, see
 * `../responses.ts`) — the only xAI endpoint that serves web search.
 *
 * SSE fixtures use the event shapes captured live on 2026-12-06 (probe runs
 * against https://api.x.ai/v1/responses with grok-4.7): item types
 * `reasoning` / `web_search_call` / `function_call` / `message`, event types
 * `response.created`, `response.reasoning_summary_text.delta`,
 * `response.web_search_call.searching`, `response.output_text.delta`,
 * `response.function_call_arguments.delta`, `response.output_item.done`,
 * `response.completed`, `response.incomplete`, `response.failed`.
 *
 * @module
 */

vi.mock('@molecule/api-i18n', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  t: vi.fn((_key: string, _values?: unknown, options?: { defaultValue?: string }) => {
    return options?.defaultValue ?? _key
  }),
}))

const { logger } = vi.hoisted(() => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}))

vi.mock('@molecule/api-bond', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getLogger: () => logger,
}))

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { ChatEvent, ChatParams } from '@molecule/api-ai'

import { createProvider } from '../provider.js'

const SEARCH_TOOL = { type: 'web_search', name: 'web_search' } as const

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

/** A mock SSE Response from recorded live event shapes. */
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

/** The live-recorded `response.completed` terminal event with a usage object. */
const completed = (usage: unknown, id = 'resp-live'): unknown => ({
  type: 'response.completed',
  response: { id, status: 'completed', usage },
})

/**
 * Run one chat() call against the official host (default config) and collect
 * its events. Server tools are attached unless the test overrides them, so the
 * request takes the Responses path.
 */
async function run(params: Partial<ChatParams>, config = {}): Promise<ChatEvent[]> {
  const provider = createProvider({ apiKey: 'k', ...config })
  const events: ChatEvent[] = []
  for await (const e of provider.chat({
    messages: [{ role: 'user', content: 'hi' }],
    serverTools: [SEARCH_TOOL],
    ...params,
  })) {
    events.push(e)
  }
  return events
}

/** The JSON body of the first fetch call. */
function sentBody(): Record<string, unknown> {
  const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
  return JSON.parse((fetch.mock.calls[0][1] as RequestInit).body as string)
}

/** The URL of the first fetch call. */
function sentUrl(): string {
  const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
  return fetch.mock.calls[0][0] as string
}

/** The mocked bond logger (warn is asserted for the custom-host tool drop). */
function loggerMocks(): { warn: ReturnType<typeof vi.fn> } {
  return logger
}

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn())
})

afterEach(() => {
  vi.unstubAllGlobals()
})

// ---------------------------------------------------------------------------
// Path decision: server tools + the official host -> /v1/responses; everything
// else keeps the chat-completions request exactly as it was.
// ---------------------------------------------------------------------------

describe('path decision', () => {
  const responsesOk = (): Response => jsonResponse(200, { output: [], usage: {} })
  const chatOk = (): Response =>
    jsonResponse(200, { choices: [{ message: { content: 'ok' } }], usage: {} })

  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('routes a request WITH server tools on the official host to /v1/responses', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(responsesOk())
    await run({ stream: false })
    expect(sentUrl()).toBe('https://api.x.ai/v1/responses')
  })

  it('keeps a request WITHOUT server tools on /v1/chat/completions (official host)', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(chatOk())
    await run({ stream: false, serverTools: [] })
    expect(sentUrl()).toBe('https://api.x.ai/v1/chat/completions')
    // Byte-identical legacy body shape (no tools key, chat-completions fields).
    const body = sentBody()
    expect(body).toMatchObject({
      model: 'grok-4.7',
      messages: [{ role: 'user', content: 'hi' }],
      max_completion_tokens: 4096,
      stream: false,
    })
    expect(body).not.toHaveProperty('tools')
    expect(body).not.toHaveProperty('input')
  })

  it('keeps a server-tool request on chat completions on a CUSTOM host and drops the tools with one warning', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(chatOk())
    await run({ stream: false }, { baseUrl: 'https://xai-proxy.test' })
    expect(sentUrl()).toBe('https://xai-proxy.test/v1/chat/completions')
    // The marker cannot be served there: chat completions rejects every
    // server-tool type with the vendor's own 4xx (verified live 2026-12-06).
    // Dropping beats forwarding a request known to fail.
    expect(sentBody()).not.toHaveProperty('tools')
    const { warn } = await loggerMocks()
    expect(warn).toHaveBeenCalledTimes(1)
  })

  it('drops server tools but keeps every other chat-completions field on a custom host', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(chatOk())
    await run(
      {
        stream: false,
        model: 'grok-4.5',
        maxTokens: 321,
        system: 'be brief',
        endUserId: 'mol_u1',
      },
      { baseUrl: 'https://xai-proxy.test' },
    )
    expect(sentBody()).toMatchObject({
      model: 'grok-4.5',
      messages: [
        { role: 'system', content: 'be brief' },
        { role: 'user', content: 'hi' },
      ],
      max_completion_tokens: 321,
      user: 'mol_u1',
      stream: false,
    })
  })
})

// ---------------------------------------------------------------------------
// Responses request shape
// ---------------------------------------------------------------------------

describe('Responses request shape', () => {
  beforeEach(() => {
    ;(globalThis.fetch as ReturnType<typeof vi.fn>).mockResolvedValue(
      jsonResponse(200, { output: [], usage: {} }),
    )
  })

  it('sends system as instructions, max_output_tokens, store:false, user, reasoning.effort', async () => {
    await run({
      stream: false,
      system: 'be terse',
      model: 'grok-4.5',
      maxTokens: 999,
      thinking: { type: 'enabled', budgetTokens: 0, effort: 'low' },
      endUserId: 'hash-1',
    })
    const body = sentBody()
    expect(body).toMatchObject({
      model: 'grok-4.5',
      instructions: 'be terse',
      max_output_tokens: 999,
      store: false,
      reasoning: { effort: 'low' },
      // The abuse-attribution field this vendor accepts AND echoes (verified
      // live 2026-12-06: response.user echoes the request `user`).
      user: 'hash-1',
      input: [{ role: 'user', content: 'hi' }],
    })
    // Verified live: reasoning items carry encrypted_content by default, so
    // the include parameter is unnecessary and is not sent.
    expect(body).not.toHaveProperty('include')
    expect(body).not.toHaveProperty('messages')
    expect(body).not.toHaveProperty('max_completion_tokens')
    expect(body).not.toHaveProperty('reasoning_effort')
    expect(body).not.toHaveProperty('previous_response_id')
  })

  it('delivers a system message that carries content blocks as its text parts', async () => {
    // A system-role message in `messages` is not special-cased into an empty
    // item: its blocks ride as the parts of a system item, in place.
    await run({
      stream: false,
      messages: [
        { role: 'system', content: [{ type: 'text', text: 'answer briefly' }] },
        { role: 'user', content: 'hi' },
      ],
    })
    expect(sentBody().input).toEqual([
      { role: 'system', content: [{ type: 'input_text', text: 'answer briefly' }] },
      { role: 'user', content: 'hi' },
    ])
  })

  it('extraBody is the base of the body; structural fields win', async () => {
    await run({
      stream: false,
      system: 'be terse',
      maxTokens: 500,
      extraBody: {
        top_p: 0.5,
        instructions: 'caller override',
        store: true,
        model: 'caller-model',
        max_output_tokens: 1,
      },
    })
    const body = sentBody()
    expect(body).toMatchObject({
      top_p: 0.5,
      instructions: 'be terse',
      store: false,
      model: 'grok-4.7',
      max_output_tokens: 500,
    })
  })

  it('sends flat, non-strict function tools plus the web_search marker (name dropped)', async () => {
    await run({
      stream: false,
      tools: [
        {
          name: 'add',
          description: 'adds',
          parameters: { type: 'object', properties: {} },
          execute: async () => 0,
        },
      ],
      toolChoice: { type: 'tool', name: 'add' },
    })
    const body = sentBody()
    expect(body.tools).toEqual([
      {
        type: 'function',
        name: 'add',
        description: 'adds',
        parameters: { type: 'object', properties: {} },
        strict: false,
      },
      { type: 'web_search' },
    ])
    expect(body.tool_choice).toEqual({ type: 'function', name: 'add' })
  })

  it("maps toolChoice 'required' to 'required'", async () => {
    await run({ stream: false, toolChoice: 'required' })
    expect(sentBody().tool_choice).toBe('required')
  })

  it('omits tool_choice when none is given', async () => {
    await run({ stream: false })
    expect(sentBody()).not.toHaveProperty('tool_choice')
  })

  it('omits reasoning when the request carries no thinking config', async () => {
    await run({ stream: false, thinking: undefined })
    expect(sentBody()).not.toHaveProperty('reasoning')
  })

  it('replays tool_use / tool_result as function_call / function_call_output items in block order', async () => {
    await run({
      stream: false,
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

  it('sends user images as input_image data URLs', async () => {
    await run({
      stream: false,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'what is this' },
            { type: 'image', mediaType: 'image/png', data: 'AAA' },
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
        ],
      },
    ])
  })

  it('turns document/audio/video blocks into visible text placeholders like the chat path', async () => {
    await run({
      stream: false,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'document', mediaType: 'application/pdf', data: 'AAA' },
            { type: 'audio', mediaType: 'audio/wav', data: 'AAA' },
            { type: 'video', mediaType: 'video/mp4', data: 'AAA' },
          ],
        },
      ],
    })
    const parts = (sentBody().input as Array<{ content: Array<Record<string, unknown>> }>)[0]!
      .content
    expect(parts.map((p) => p.text)).toEqual([
      '[Document attachment (application/pdf) — not supported by this provider]',
      '[Audio attachment (audio/wav) — not supported by this provider]',
      '[Video attachment (video/mp4) — not supported by this provider]',
    ])
  })
})

// ---------------------------------------------------------------------------
// Replaying reasoning and web search items (no re-search loop) — verified live
// 2026-12-06: a follow-up without the prior reasoning + web_search_call items
// made the model search again (an extra billed search); replaying them ended it.
// ---------------------------------------------------------------------------

describe('replaying reasoning and web search items', () => {
  const reasoning = {
    id: 'rs_1',
    type: 'reasoning',
    status: 'completed',
    summary: [{ type: 'summary_text', text: 'thinking' }],
    encrypted_content: 'ENC',
  }
  const search = {
    id: 'ws_1',
    type: 'web_search_call',
    status: 'completed',
    action: { type: 'search', query: 'news', sources: [] },
  }
  const sig = (model: string, items: unknown[]): string =>
    'xai-responses-items:v1:' + JSON.stringify({ model, items })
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
      jsonResponse(200, { output: [], usage: {} }),
    )
  })

  it('streaming: attaches the reasoning + search items before a function call to that call', async () => {
    ;(globalThis.fetch as ReturnType<typeof vi.fn>).mockResolvedValue(
      sseResponse([
        { type: 'response.created', response: { status: 'in_progress' } },
        { type: 'response.output_item.done', item: reasoning },
        { type: 'response.output_item.done', item: search },
        {
          type: 'response.output_item.done',
          item: {
            id: 'fc_1',
            type: 'function_call',
            call_id: 'call_1',
            name: 'w',
            arguments: '{}',
            status: 'completed',
          },
        },
        {
          type: 'response.output_item.done',
          item: {
            id: 'fc_2',
            type: 'function_call',
            call_id: 'call_2',
            name: 'w',
            arguments: '{}',
            status: 'completed',
          },
        },
        completed({ input_tokens: 1, output_tokens: 1 }),
      ]),
    )
    const uses = (await run({ model: 'grok-4.5' })).filter((e) => e.type === 'tool_use') as Array<{
      signature?: string
    }>
    expect(uses).toHaveLength(2)
    expect(uses[0]!.signature).toBe(sig('grok-4.5', [reasoning, search]))
    // Each item replays once: the second call carries nothing new.
    expect(uses[1]).not.toHaveProperty('signature')
  })

  it('replays the items immediately before the rebuilt function_call', async () => {
    await run({
      stream: false,
      model: 'grok-4.5',
      messages: history(sig('grok-4.5', [reasoning, search])),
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
      model: 'grok-4.7',
      messages: history(sig('grok-4.5', [reasoning, search])),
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
    await run({ stream: false, messages: history('Q2lxYTEyMzQ=') })
    const input = sentBody().input as Array<{ type?: string }>
    expect(input.map((i) => i.type)).toEqual([undefined, 'function_call', 'function_call_output'])
  })

  it('drops an unreadable replay signature instead of failing the request', async () => {
    await run({ stream: false, messages: history('xai-responses-items:v1:{not json') })
    const input = sentBody().input as Array<{ type?: string }>
    expect(input.map((i) => i.type)).toEqual([undefined, 'function_call', 'function_call_output'])
  })
})

// ---------------------------------------------------------------------------
// Non-streaming parsing
// ---------------------------------------------------------------------------

describe('Responses parsing — non-streaming', () => {
  it('yields thinking, text, tool_use (with replay items), and usage with the vendor search count', async () => {
    ;(globalThis.fetch as ReturnType<typeof vi.fn>).mockResolvedValue(
      jsonResponse(200, {
        id: 'resp-1',
        model: 'grok-4.7',
        output: [
          {
            type: 'reasoning',
            id: 'rs_1',
            status: 'completed',
            summary: [{ type: 'summary_text', text: 'Let me look.' }],
            encrypted_content: 'ENC',
          },
          {
            type: 'web_search_call',
            id: 'ws_1',
            status: 'completed',
            action: { type: 'search', query: 'q', sources: [] },
          },
          {
            type: 'function_call',
            id: 'fc_1',
            call_id: 'call_1',
            name: 'get_weather',
            arguments: '{"city":"Tokyo"}',
            status: 'completed',
          },
          {
            type: 'message',
            id: 'msg_1',
            role: 'assistant',
            status: 'completed',
            content: [
              {
                type: 'output_text',
                text: 'Tokyo is sunny.',
                logprobs: [],
                annotations: [
                  {
                    type: 'url_citation',
                    url: 'https://x.test',
                    start_index: 0,
                    end_index: 1,
                    title: '1',
                  },
                ],
              },
            ],
          },
        ],
        usage: {
          input_tokens: 100,
          output_tokens: 50,
          output_tokens_details: { reasoning_tokens: 30 },
          input_tokens_details: { cached_tokens: 40 },
          num_server_side_tools_used: 2,
          server_side_tool_usage_details: { web_search_calls: 2 },
        },
      }),
    )
    const events = await run({ stream: false, model: 'grok-4.7' })
    expect(events).toEqual([
      // Reasoning summaries are thinking content, the same convention the chat
      // path keeps for reasoning_content. Events follow the vendor's output
      // item order (message items come after function_call items).
      { type: 'thinking', content: 'Let me look.' },
      {
        type: 'tool_use',
        id: 'call_1',
        name: 'get_weather',
        input: { city: 'Tokyo' },
        signature:
          'xai-responses-items:v1:' +
          JSON.stringify({
            model: 'grok-4.7',
            // The reasoning AND the search that preceded the call ride along.
            items: [
              {
                type: 'reasoning',
                id: 'rs_1',
                status: 'completed',
                summary: [{ type: 'summary_text', text: 'Let me look.' }],
                encrypted_content: 'ENC',
              },
              {
                type: 'web_search_call',
                id: 'ws_1',
                status: 'completed',
                action: { type: 'search', query: 'q', sources: [] },
              },
            ],
          }),
      },
      { type: 'text', content: 'Tokyo is sunny.' },
      {
        type: 'done',
        usage: {
          // output_tokens already includes reasoning tokens on this endpoint.
          inputTokens: 60,
          outputTokens: 50,
          reasoningOutputTokens: 30,
          cacheReadInputTokens: 40,
          webSearchRequests: 2,
        },
      },
    ])
  })

  it('reports no webSearchRequests when the usage carries no server-side tool details', async () => {
    ;(globalThis.fetch as ReturnType<typeof vi.fn>).mockResolvedValue(
      jsonResponse(200, {
        output: [{ type: 'message', content: [{ type: 'output_text', text: 'ok' }] }],
        usage: { input_tokens: 5, output_tokens: 2 },
      }),
    )
    const done = (await run({ stream: false })).at(-1)
    expect(done).toMatchObject({ type: 'done', usage: { inputTokens: 5, outputTokens: 2 } })
    expect((done as { usage: Record<string, unknown> }).usage).not.toHaveProperty(
      'webSearchRequests',
    )
  })
})

// ---------------------------------------------------------------------------
// Streaming parsing — fixtures in the live-recorded event shapes
// ---------------------------------------------------------------------------

describe('Responses parsing — streaming', () => {
  it('yields thinking then text deltas, tool progress in order, and terminal usage with the search count', async () => {
    ;(globalThis.fetch as ReturnType<typeof vi.fn>).mockResolvedValue(
      sseResponse([
        {
          type: 'response.created',
          response: { id: 'resp-live', model: 'grok-4.7', status: 'in_progress' },
        },
        { type: 'response.in_progress', response: { status: 'in_progress' } },
        {
          type: 'response.output_item.added',
          item: { id: 'rs_1', type: 'reasoning', status: 'in_progress', summary: [] },
        },
        { type: 'response.reasoning_summary_part.added', item_id: 'rs_1' },
        { type: 'response.reasoning_summary_text.delta', item_id: 'rs_1', delta: 'Search ' },
        { type: 'response.reasoning_summary_text.delta', item_id: 'rs_1', delta: 'first.' },
        { type: 'response.reasoning_summary_text.done', item_id: 'rs_1' },
        { type: 'response.reasoning_summary_part.done', item_id: 'rs_1' },
        {
          type: 'response.output_item.done',
          item: {
            id: 'rs_1',
            type: 'reasoning',
            status: 'completed',
            summary: [{ type: 'summary_text', text: 'Search first.' }],
            encrypted_content: 'ENC',
          },
        },
        {
          type: 'response.output_item.added',
          item: {
            id: 'ws_1',
            type: 'web_search_call',
            status: 'in_progress',
            action: { type: 'search', query: '', sources: [] },
          },
        },
        { type: 'response.web_search_call.in_progress', item_id: 'ws_1' },
        { type: 'response.web_search_call.searching', item_id: 'ws_1' },
        {
          type: 'response.output_item.done',
          item: {
            id: 'ws_1',
            type: 'web_search_call',
            status: 'completed',
            action: { type: 'search', query: 'q', sources: [] },
          },
        },
        { type: 'response.web_search_call.completed', item_id: 'ws_1' },
        {
          type: 'response.output_item.added',
          item: {
            id: 'fc_1',
            type: 'function_call',
            call_id: 'call_1',
            name: 'get_weather',
            arguments: '',
            status: 'in_progress',
          },
        },
        { type: 'response.function_call_arguments.delta', item_id: 'fc_1', delta: '{"city":' },
        { type: 'response.function_call_arguments.delta', item_id: 'fc_1', delta: '"Tokyo"}' },
        { type: 'response.function_call_arguments.done', item_id: 'fc_1' },
        {
          type: 'response.output_item.done',
          item: {
            id: 'fc_1',
            type: 'function_call',
            call_id: 'call_1',
            name: 'get_weather',
            arguments: '{"city":"Tokyo"}',
            status: 'completed',
          },
        },
        completed({
          input_tokens: 200,
          output_tokens: 90,
          output_tokens_details: { reasoning_tokens: 80 },
          input_tokens_details: { cached_tokens: 50 },
          num_server_side_tools_used: 1,
          server_side_tool_usage_details: { web_search_calls: 1 },
        }),
      ]),
    )
    const events = (await run({ requestId: 'req-test' })).filter((e) => e.type !== 'keep_alive')
    expect(events).toEqual([
      { type: 'thinking', content: 'Search ' },
      { type: 'thinking', content: 'first.' },
      // Metering snapshot when the search starts: the search is billed even if
      // the turn is cut before any token count is known.
      { type: 'usage', usage: { inputTokens: 0, outputTokens: 0, webSearchRequests: 1 } },
      { type: 'tool_use_start', id: 'call_1', name: 'get_weather' },
      { type: 'tool_input_delta', id: 'call_1', chars: 8, text: '{"city":' },
      { type: 'tool_input_delta', id: 'call_1', chars: 8, text: '"Tokyo"}' },
      {
        type: 'tool_use',
        id: 'call_1',
        name: 'get_weather',
        input: { city: 'Tokyo' },
        // The reasoning + search that preceded the call replay with it.
        signature:
          'xai-responses-items:v1:' +
          JSON.stringify({
            model: 'grok-4.7',
            items: [
              {
                id: 'rs_1',
                type: 'reasoning',
                status: 'completed',
                summary: [{ type: 'summary_text', text: 'Search first.' }],
                encrypted_content: 'ENC',
              },
              {
                id: 'ws_1',
                type: 'web_search_call',
                status: 'completed',
                action: { type: 'search', query: 'q', sources: [] },
              },
            ],
          }),
      },
      {
        type: 'done',
        usage: {
          inputTokens: 150,
          outputTokens: 90,
          reasoningOutputTokens: 80,
          cacheReadInputTokens: 50,
          webSearchRequests: 1,
        },
        provider: {
          requestId: 'req-test',
          responseId: 'resp-live',
          model: 'grok-4.7',
          endpoint: 'https://api.x.ai/v1/responses',
        },
      },
    ])
  })

  it('streams plain text and ends with a usage that reports no searches when none ran', async () => {
    ;(globalThis.fetch as ReturnType<typeof vi.fn>).mockResolvedValue(
      sseResponse([
        {
          type: 'response.created',
          response: { id: 'resp-2', model: 'grok-4.7', status: 'in_progress' },
        },
        {
          type: 'response.output_item.added',
          item: {
            id: 'msg_1',
            type: 'message',
            role: 'assistant',
            status: 'in_progress',
            content: [],
          },
        },
        { type: 'response.content_part.added', item_id: 'msg_1' },
        { type: 'response.output_text.delta', item_id: 'msg_1', delta: 'Hello' },
        { type: 'response.output_text.delta', item_id: 'msg_1', delta: ' world' },
        { type: 'response.output_text.done', item_id: 'msg_1' },
        { type: 'response.content_part.done', item_id: 'msg_1' },
        {
          type: 'response.output_item.done',
          item: {
            id: 'msg_1',
            type: 'message',
            role: 'assistant',
            status: 'completed',
            content: [{ type: 'output_text', text: 'Hello world' }],
          },
        },
        completed({ input_tokens: 10, output_tokens: 4 }, 'resp-2'),
      ]),
    )
    const events = (await run({})).filter((e) => e.type !== 'keep_alive')
    expect(events).toEqual([
      { type: 'text', content: 'Hello' },
      { type: 'text', content: ' world' },
      {
        type: 'done',
        usage: { inputTokens: 10, outputTokens: 4, cacheReadInputTokens: 0 },
        provider: {
          requestId: expect.any(String),
          responseId: 'resp-2',
          model: 'grok-4.7',
          endpoint: 'https://api.x.ai/v1/responses',
        },
      },
    ])
    // The request carried a server tool, but the vendor ran none and reported
    // none — no search count may appear.
    const done = events.at(-1) as { usage: Record<string, unknown> }
    expect(done.usage).not.toHaveProperty('webSearchRequests')
  })

  it('silent vendor events yield keep_alive', async () => {
    ;(globalThis.fetch as ReturnType<typeof vi.fn>).mockResolvedValue(
      sseResponse([
        { type: 'response.created', response: { status: 'in_progress' } },
        { type: 'response.web_search_call.searching', item_id: 'ws_1' },
        completed({ input_tokens: 1, output_tokens: 1 }),
      ]),
    )
    const events = await run({})
    expect(events.some((e) => e.type === 'keep_alive')).toBe(true)
    expect(events.at(-1)?.type).toBe('done')
  })

  it('response.incomplete (output limit hit) still ends with done', async () => {
    ;(globalThis.fetch as ReturnType<typeof vi.fn>).mockResolvedValue(
      sseResponse([
        { type: 'response.output_text.delta', delta: 'partial' },
        {
          type: 'response.incomplete',
          response: {
            status: 'incomplete',
            incomplete_details: { reason: 'max_output_tokens' },
            usage: { input_tokens: 5, output_tokens: 9 },
          },
        },
      ]),
    )
    const events = await run({})
    expect(events.at(-1)).toMatchObject({
      type: 'done',
      usage: { inputTokens: 5, outputTokens: 9, cacheReadInputTokens: 0 },
    })
    expect(events.find((e) => e.type === 'error')).toBeUndefined()
  })

  it('an in-stream error event surfaces as an error and no done follows', async () => {
    ;(globalThis.fetch as ReturnType<typeof vi.fn>).mockResolvedValue(
      sseResponse([
        { type: 'response.output_text.delta', delta: 'x' },
        { type: 'error', code: 'rate_limit_exceeded', message: 'Rate limit reached' },
        completed({ input_tokens: 1, output_tokens: 1 }),
      ]),
    )
    const events = await run({})
    expect(events.find((e) => e.type === 'error')).toMatchObject({
      message: 'AI rate limit exceeded. Please try again shortly.',
      errorKey: 'ai.error.apiError',
    })
    expect(events.find((e) => e.type === 'done')).toBeUndefined()
  })

  it('response.failed surfaces its nested error', async () => {
    ;(globalThis.fetch as ReturnType<typeof vi.fn>).mockResolvedValue(
      sseResponse([
        {
          type: 'response.failed',
          response: { error: { code: 'server_error', message: 'The server is overloaded' } },
        },
      ]),
    )
    const events = await run({})
    expect(events.at(-1)).toMatchObject({
      type: 'error',
      message: 'AI service is temporarily overloaded. Please try again in a moment.',
    })
  })

  it('a stream cut before a terminal event is one sanitized error, not a done', async () => {
    ;(globalThis.fetch as ReturnType<typeof vi.fn>).mockResolvedValue(
      sseResponse([{ type: 'response.output_text.delta', delta: 'x' }]),
    )
    const events = await run({})
    expect(events.at(-1)).toMatchObject({
      type: 'error',
      message: 'AI service error. Please try again.',
      errorKey: 'ai.error.apiError',
    })
    expect(events.find((e) => e.type === 'done')).toBeUndefined()
  })
})

// ---------------------------------------------------------------------------
// Identity check — the vendor echoes the request `user` on the response
// envelope (verified live 2026-12-06); a reply naming somebody else is not ours.
// ---------------------------------------------------------------------------

describe('Responses stream — identity check', () => {
  /** A raw reader response (spied cancel/releaseLock) for early-exit assertions. */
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

  it('refuses a reply whose echoed user identity is not ours, instead of streaming it on', async () => {
    const { response, cancel, releaseLock } = rawReaderResponse([
      {
        type: 'response.created',
        response: { id: 'resp-x', status: 'in_progress', user: 'mol_someone_else' },
      },
      { type: 'response.output_text.delta', delta: 'theirs' },
    ])
    ;(globalThis.fetch as ReturnType<typeof vi.fn>).mockResolvedValue(response)

    const events = await run({ requestId: 'req-abc', endUserId: 'mol_ours' })

    expect(events.find((e) => e.type === 'error')).toMatchObject({
      type: 'error',
      errorKey: 'ai.error.apiError',
    })
    expect(events.some((e) => e.type === 'text')).toBe(false)
    expect(events.some((e) => e.type === 'done')).toBe(false)
    // The unread remainder of the body was released, then the lock dropped.
    expect(cancel).toHaveBeenCalledTimes(1)
    expect(releaseLock).toHaveBeenCalledTimes(1)
  })

  it('refuses a reply whose echoed request id is not ours', async () => {
    const { response } = rawReaderResponse([
      {
        type: 'response.created',
        response: { status: 'in_progress' },
        request_id: 'someone-elses-request',
      },
      { type: 'response.output_text.delta', delta: 'theirs' },
    ])
    ;(globalThis.fetch as ReturnType<typeof vi.fn>).mockResolvedValue(response)

    const events = await run({ requestId: 'req-abc' })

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
        response: { id: 'resp-ok', status: 'in_progress', user: 'mol_ours' },
        request_id: 'req-abc',
      },
      { type: 'response.output_text.delta', delta: 'ours' },
      completed({ input_tokens: 1, output_tokens: 1 }),
    ])
    ;(globalThis.fetch as ReturnType<typeof vi.fn>).mockResolvedValue(response)

    const events = await run({ requestId: 'req-abc', endUserId: 'mol_ours' })

    expect(events.some((e) => e.type === 'text' && e.content === 'ours')).toBe(true)
    expect(events.at(-1)).toMatchObject({ type: 'done' })
  })
})

// ---------------------------------------------------------------------------
// Transport contract — identical to the chat-completions path of this package.
// ---------------------------------------------------------------------------

describe('Responses stream — transport hardening', () => {
  async function collectAll(
    params: Record<string, unknown>,
  ): Promise<Array<{ type: string; message?: string; errorKey?: string }>> {
    const events: Array<{ type: string; message?: string; errorKey?: string }> = []
    const provider = createProvider({ apiKey: 'k' })
    for await (const e of provider.chat({
      messages: [{ role: 'user', content: 'x' }],
      serverTools: [SEARCH_TOOL],
      ...params,
    })) {
      events.push(e as { type: string; message?: string; errorKey?: string })
    }
    return events
  }

  it('a body that dies MID-STREAM yields the sanitized error event, not a raw TypeError', async () => {
    ;(globalThis.fetch as ReturnType<typeof vi.fn>).mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Headers(),
      body: {
        getReader: () => ({
          read: () => Promise.reject(new TypeError('terminated')),
          releaseLock: () => {},
        }),
      },
    })
    const events = await collectAll({})
    expect(events.find((e) => e.type === 'error')).toMatchObject({
      message: 'AI service error. Please try again.',
      errorKey: 'ai.error.apiError',
    })
    expect(events.some((e) => e.type === 'done')).toBe(false)
  })

  it('the provider DEFAULT timeout firing mid-stream yields the sanitized error event', async () => {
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
          releaseLock: () => {},
        }),
      },
    })
    const events = await collectAll({})
    expect(events.find((e) => e.type === 'error')).toMatchObject({
      errorKey: 'ai.error.apiError',
    })
  })

  it('rethrows when the CALLER signal aborted mid-stream (the caller owns that abort)', async () => {
    const controller = new AbortController()
    const reason = new Error('caller gave up')
    ;(globalThis.fetch as ReturnType<typeof vi.fn>).mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Headers(),
      body: {
        getReader: () => ({
          read: () => {
            controller.abort(reason)
            return Promise.reject(reason)
          },
          releaseLock: () => {},
        }),
      },
    })
    const provider = createProvider({ apiKey: 'k' })
    await expect(
      (async () => {
        for await (const _ of provider.chat({
          messages: [{ role: 'user', content: 'x' }],
          serverTools: [SEARCH_TOOL],
          signal: controller.signal,
        })) {
          // drain
        }
      })(),
    ).rejects.toBe(reason)
  })
})
