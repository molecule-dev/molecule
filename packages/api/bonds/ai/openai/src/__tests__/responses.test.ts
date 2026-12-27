import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { ChatEvent, ChatParams } from '@molecule/api-ai'

import { createProvider } from '../provider.js'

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
 * the live API, 2026-09-24).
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

const completed = (usage: unknown): unknown => ({
  type: 'response.completed',
  response: { status: 'completed', usage },
})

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

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn())
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('endpoint selection', () => {
  const ok = (): Response => jsonResponse(200, { output: [], usage: {} })

  it('uses /v1/responses on OpenAI’s own API by default', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(ok())
    await run({ stream: false })
    expect(fetch.mock.calls[0][0]).toBe('https://api.openai.com/v1/responses')
  })

  it('uses /v1/responses when baseUrl is explicitly OpenAI’s host', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(ok())
    await run({ stream: false }, { baseUrl: 'https://api.openai.com' })
    expect(fetch.mock.calls[0][0]).toBe('https://api.openai.com/v1/responses')
  })

  it('uses /v1/chat/completions for any other baseUrl (OpenAI-compatible servers)', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(jsonResponse(200, { choices: [], usage: {} }))
    await run({ stream: false }, { baseUrl: 'https://compat.test' })
    expect(fetch.mock.calls[0][0]).toBe('https://compat.test/v1/chat/completions')
  })

  it('config.api overrides the default in either direction', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(ok())
    await run({ stream: false }, { baseUrl: 'https://proxy.test', api: 'responses' })
    expect(fetch.mock.calls[0][0]).toBe('https://proxy.test/v1/responses')
  })
})

describe('Responses request shape', () => {
  beforeEach(() => {
    ;(globalThis.fetch as ReturnType<typeof vi.fn>).mockResolvedValue(
      jsonResponse(200, { output: [], usage: {} }),
    )
  })

  it('sends the system prompt as the first developer input item, max_output_tokens, store:false, reasoning.effort', async () => {
    // Not the top-level `instructions` field: GPT-6.2 models bill that field
    // uncached on every request (an identical second request read 0 cached
    // tokens live, 2026-12-06), while the same text as the first developer
    // message in `input` is cached from the second request on.
    await run({
      stream: false,
      system: 'be terse',
      model: 'gpt-6-astra',
      maxTokens: 999,
      thinking: { type: 'enabled', budgetTokens: 0, effort: 'high' },
      endUserId: 'hash-1',
    })
    const body = sentBody()
    expect(body).toMatchObject({
      model: 'gpt-6-astra',
      max_output_tokens: 999,
      store: false,
      reasoning: { effort: 'high' },
      safety_identifier: 'hash-1',
      input: [
        { role: 'developer', content: 'be terse' },
        { role: 'user', content: 'hi' },
      ],
    })
    expect(body).not.toHaveProperty('instructions')
    expect(body).not.toHaveProperty('messages')
    expect(body).not.toHaveProperty('max_completion_tokens')
    expect(body).not.toHaveProperty('reasoning_effort')
  })

  it('sends no developer item when the request has no system prompt', async () => {
    await run({ stream: false })
    expect(sentBody().input).toEqual([{ role: 'user', content: 'hi' }])
    expect(sentBody()).not.toHaveProperty('instructions')
  })

  it('delivers a system message that carries content blocks as its text parts', async () => {
    // A system-role message in `messages` is not special-cased into an empty
    // item: its blocks ride as the parts of a system item, in place, after the
    // system prompt.
    await run({
      stream: false,
      system: 'be terse',
      messages: [
        { role: 'system', content: [{ type: 'text', text: 'answer briefly' }] },
        { role: 'user', content: 'hi' },
      ],
    })
    expect(sentBody().input).toEqual([
      { role: 'developer', content: 'be terse' },
      { role: 'system', content: [{ type: 'input_text', text: 'answer briefly' }] },
      { role: 'user', content: 'hi' },
    ])
  })

  it('replays tool_use / tool_result as function_call / function_call_output items WITHOUT item ids', async () => {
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

  it('sends flat, non-strict function tools plus server tools (name dropped)', async () => {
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
      serverTools: [{ type: 'web_search', name: 'web_search' }],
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
})

describe('Responses parsing', () => {
  it('non-streaming: yields text, tool_use, and usage with cache read/write split out', async () => {
    ;(globalThis.fetch as ReturnType<typeof vi.fn>).mockResolvedValue(
      jsonResponse(200, {
        output: [
          { type: 'reasoning', summary: [] },
          { type: 'message', content: [{ type: 'output_text', text: 'hello' }] },
          { type: 'function_call', call_id: 'c1', name: 'add', arguments: '{"a":1}' },
        ],
        usage: {
          input_tokens: 100,
          output_tokens: 7,
          input_tokens_details: { cached_tokens: 30, cache_write_tokens: 50 },
        },
      }),
    )
    expect(await run({ stream: false })).toEqual([
      { type: 'text', content: 'hello' },
      {
        type: 'tool_use',
        id: 'c1',
        name: 'add',
        input: { a: 1 },
        // The reasoning that preceded the call rides along for replay.
        signature:
          'openai-responses-items:v1:' +
          JSON.stringify({ model: 'gpt-6-luna', items: [{ type: 'reasoning', summary: [] }] }),
      },
      {
        type: 'done',
        usage: {
          inputTokens: 20,
          outputTokens: 7,
          cacheReadInputTokens: 30,
          cacheCreationInputTokens: 50,
        },
        provider: expect.objectContaining({
          endpoint: 'https://api.openai.com/v1/responses',
          model: 'gpt-6-luna',
          requestId: expect.any(String),
        }),
      },
    ])
  })

  it('streaming: text deltas, tool-call start/progress/complete, then done', async () => {
    ;(globalThis.fetch as ReturnType<typeof vi.fn>).mockResolvedValue(
      sseResponse([
        { type: 'response.created', response: { status: 'in_progress' } },
        { type: 'response.output_text.delta', item_id: 'msg_1', delta: 'Hi' },
        {
          type: 'response.output_item.added',
          item: {
            id: 'fc_1',
            type: 'function_call',
            call_id: 'call_1',
            name: 'add',
            arguments: '',
          },
        },
        { type: 'response.function_call_arguments.delta', item_id: 'fc_1', delta: '{"a":' },
        { type: 'response.function_call_arguments.delta', item_id: 'fc_1', delta: '1}' },
        {
          type: 'response.output_item.done',
          item: {
            id: 'fc_1',
            type: 'function_call',
            call_id: 'call_1',
            name: 'add',
            arguments: '{"a":1}',
          },
        },
        completed({
          input_tokens: 10,
          output_tokens: 3,
          input_tokens_details: { cached_tokens: 4 },
        }),
      ]),
    )
    const events = (await run({ requestId: 'req-test' })).filter((e) => e.type !== 'keep_alive')
    expect(events).toEqual([
      { type: 'text', content: 'Hi' },
      { type: 'tool_use_start', id: 'call_1', name: 'add' },
      { type: 'tool_input_delta', id: 'call_1', chars: 5, text: '{"a":' },
      { type: 'tool_input_delta', id: 'call_1', chars: 2, text: '1}' },
      { type: 'tool_use', id: 'call_1', name: 'add', input: { a: 1 } },
      {
        type: 'done',
        usage: { inputTokens: 6, outputTokens: 3, cacheReadInputTokens: 4 },
        // Per-call correlation: the request id we minted/sent and the endpoint
        // that served it (see ProviderResponseMeta).
        provider: { requestId: 'req-test', endpoint: 'https://api.openai.com/v1/responses' },
      },
    ])
  })

  it('streaming: response.incomplete (output limit hit) still ends with done', async () => {
    ;(globalThis.fetch as ReturnType<typeof vi.fn>).mockResolvedValue(
      sseResponse([
        { type: 'response.output_text.delta', delta: 'partial' },
        {
          type: 'response.incomplete',
          response: {
            incomplete_details: { reason: 'max_output_tokens' },
            usage: { input_tokens: 5, output_tokens: 9 },
          },
        },
      ]),
    )
    const events = await run({ requestId: 'req-test' })
    expect(events.at(-1)).toEqual({
      type: 'done',
      usage: { inputTokens: 5, outputTokens: 9, cacheReadInputTokens: 0 },
      provider: { requestId: 'req-test', endpoint: 'https://api.openai.com/v1/responses' },
    })
  })

  it('streaming: an error event surfaces as error and no done follows', async () => {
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
    })
    expect(events.find((e) => e.type === 'done')).toBeUndefined()
  })

  it('streaming: response.failed surfaces its nested error', async () => {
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

  it('streaming: a stream cut before a terminal event is an error, not a done', async () => {
    ;(globalThis.fetch as ReturnType<typeof vi.fn>).mockResolvedValue(
      sseResponse([{ type: 'response.output_text.delta', delta: 'x' }]),
    )
    const events = await run({})
    expect(events.at(-1)).toMatchObject({ type: 'error' })
    expect(events.find((e) => e.type === 'done')).toBeUndefined()
  })

  it('non-streaming: counts web_search_call items as webSearchRequests', async () => {
    ;(globalThis.fetch as ReturnType<typeof vi.fn>).mockResolvedValue(
      jsonResponse(200, {
        output: [
          { type: 'web_search_call', status: 'completed', action: { type: 'search' } },
          { type: 'web_search_call', status: 'completed', action: { type: 'search' } },
          { type: 'message', content: [{ type: 'output_text', text: 'found' }] },
        ],
        usage: { input_tokens: 10, output_tokens: 2 },
      }),
    )
    expect((await run({ stream: false })).at(-1)).toMatchObject({
      type: 'done',
      usage: { webSearchRequests: 2 },
    })
  })

  it('streaming: counts each web_search_call as it starts, snapshots it, and reports it on done', async () => {
    ;(globalThis.fetch as ReturnType<typeof vi.fn>).mockResolvedValue(
      sseResponse([
        {
          type: 'response.output_item.added',
          item: { id: 'ws_1', type: 'web_search_call', status: 'in_progress' },
        },
        { type: 'response.web_search_call.searching', item_id: 'ws_1' },
        completed({ input_tokens: 10, output_tokens: 2 }),
      ]),
    )
    const events = await run({})
    // Snapshot so a turn cut mid-search still meters the search.
    expect(events.find((e) => e.type === 'usage')).toMatchObject({
      usage: { webSearchRequests: 1 },
    })
    expect(events.at(-1)).toMatchObject({ type: 'done', usage: { webSearchRequests: 1 } })
  })

  it('streaming: events that carry nothing (server-tool progress) yield keep_alive', async () => {
    ;(globalThis.fetch as ReturnType<typeof vi.fn>).mockResolvedValue(
      sseResponse([
        { type: 'response.web_search_call.searching', item_id: 'ws_1' },
        completed({ input_tokens: 1, output_tokens: 1 }),
      ]),
    )
    const events = await run({})
    expect(events.some((e) => e.type === 'keep_alive')).toBe(true)
    expect(events.at(-1)?.type).toBe('done')
  })
})

describe('replaying reasoning and web search items (no re-search loop)', () => {
  const reasoning = { id: 'rs_1', type: 'reasoning', summary: [], encrypted_content: 'ENC' }
  const search = {
    id: 'ws_1',
    type: 'web_search_call',
    status: 'completed',
    action: { type: 'search' },
  }
  const sig = (model: string, items: unknown[]): string =>
    'openai-responses-items:v1:' + JSON.stringify({ model, items })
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

  it('requests encrypted reasoning so it can be replayed statelessly', async () => {
    await run({ stream: false })
    expect(sentBody().include).toEqual(['reasoning.encrypted_content'])
  })

  it('streaming: attaches the reasoning + search items before a call to that call', async () => {
    ;(globalThis.fetch as ReturnType<typeof vi.fn>).mockResolvedValue(
      sseResponse([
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
          },
        },
        completed({ input_tokens: 1, output_tokens: 1 }),
      ]),
    )
    const uses = (await run({ model: 'gpt-6-astra' })).filter(
      (e) => e.type === 'tool_use',
    ) as Array<{
      signature?: string
    }>
    expect(uses[0].signature).toBe(sig('gpt-6-astra', [reasoning, search]))
    // Each item replays once: the second call carries nothing new.
    expect(uses[1].signature).toBeUndefined()
  })

  it('replays the items immediately before the rebuilt function_call', async () => {
    await run({
      stream: false,
      model: 'gpt-6-astra',
      messages: history(sig('gpt-6-astra', [reasoning, search])),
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
      model: 'gpt-6-luna',
      messages: history(sig('gpt-6-astra', [reasoning, search])),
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
    await run({ stream: false, messages: history('openai-responses-items:v1:{not json') })
    const input = sentBody().input as Array<{ type?: string }>
    expect(input.map((i) => i.type)).toEqual([undefined, 'function_call', 'function_call_output'])
  })
})

// ---------------------------------------------------------------------------
// Transport hardening on the Responses stream
// ---------------------------------------------------------------------------

describe('Responses stream — transport hardening', () => {
  /**
   * A mock streaming Response whose reader carries `cancel`/`releaseLock`
   * spies, so early-exit cleanup can be asserted.
   */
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

  it('cancels the response body when a mid-stream error event stops the stream early', async () => {
    // The generator returns at the error event while the body still has unread
    // stream behind it. A live-but-unread body holds its connection out of the
    // pool until GC reclaims it — the unread remainder must be released.
    const { response, cancel, releaseLock } = rawReaderResponse([
      { type: 'response.output_text.delta', delta: 'x' },
      { type: 'error', code: 'rate_limit_exceeded', message: 'Rate limit reached' },
    ])
    ;(globalThis.fetch as ReturnType<typeof vi.fn>).mockResolvedValue(response)

    const events = await run({})

    expect(events.find((e) => e.type === 'error')).toBeDefined()
    // The unread remainder of the body was released, then the lock dropped.
    expect(cancel).toHaveBeenCalledTimes(1)
    expect(releaseLock).toHaveBeenCalledTimes(1)
    expect(events.find((e) => e.type === 'done')).toBeUndefined()
  })

  it('refuses a reply whose echoed user identity is not ours, instead of streaming it on', async () => {
    // 2026-10-16 a conversation was handed a complete foreign completion and
    // nothing could tell. Every sibling transport checks whatever identity the
    // host echoes back against the request's own; the Responses stream must
    // too.
    const { response } = rawReaderResponse([
      {
        type: 'response.created',
        response: { status: 'in_progress', user: 'mol_someone_else' },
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
        response: { status: 'in_progress', user: 'mol_ours' },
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

  it('a search snapshot carries the real counts the stream already reported instead of zeroing them', async () => {
    // The usage snapshot is the consumer's latest snapshot — booked as-is when
    // a stream is cut. Once the stream has reported real token counts, a later
    // search start must carry them forward, never overwrite them with zeros.
    ;(globalThis.fetch as ReturnType<typeof vi.fn>).mockResolvedValue(
      sseResponse([
        completed({ input_tokens: 10, output_tokens: 2 }),
        {
          type: 'response.output_item.added',
          item: { id: 'ws_1', type: 'web_search_call', status: 'in_progress' },
        },
      ]),
    )

    const events = await run({})

    expect(events.find((e) => e.type === 'usage')).toMatchObject({
      usage: { inputTokens: 10, outputTokens: 2, webSearchRequests: 1 },
    })
  })
})
