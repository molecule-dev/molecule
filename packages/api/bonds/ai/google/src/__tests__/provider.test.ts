import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// ---------------------------------------------------------------------------
// Mocks — keep the bond isolated from the logger + i18n runtime.
// ---------------------------------------------------------------------------

vi.mock('@molecule/api-bond', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getLogger: () => ({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    trace: vi.fn(),
  }),
}))

vi.mock('@molecule/api-i18n', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  t: (key: string, _values?: unknown, options?: { defaultValue?: string }) =>
    options?.defaultValue ?? key,
}))

import { createProvider } from '../provider.js'

// ---------------------------------------------------------------------------
// Types + helpers
// ---------------------------------------------------------------------------

type Evt = { type: string; message?: string; [k: string]: unknown }

const mockFetch = vi.fn()

/** Collects all events from an async iterable. */
async function collectEvents(iterable: AsyncIterable<Evt>): Promise<Evt[]> {
  const events: Evt[] = []
  for await (const event of iterable) events.push(event)
  return events
}

/** Collects events AND captures a thrown error (this bond throws after emitting an error event). */
async function collectEventsCatch(
  iterable: AsyncIterable<Evt>,
): Promise<{ events: Evt[]; error: unknown }> {
  const events: Evt[] = []
  let error: unknown = null
  try {
    for await (const event of iterable) events.push(event)
  } catch (err) {
    error = err
  }
  return { events, error }
}

/** Encodes a Gemini response object as an SSE `data:` line. */
function sse(obj: unknown): string {
  return `data: ${JSON.stringify(obj)}\n`
}

/** Builds a streaming Response whose reader emits each raw string as one `read()`. */
function streamRaw(chunks: string[]): Record<string, unknown> {
  const encoder = new TextEncoder()
  let i = 0
  return {
    ok: true,
    status: 200,
    headers: new Headers(),
    body: {
      getReader: () => ({
        read: () => {
          if (i >= chunks.length) return Promise.resolve({ done: true, value: undefined })
          return Promise.resolve({ done: false, value: encoder.encode(chunks[i++]) })
        },
        releaseLock: () => {},
      }),
    },
  }
}

/** An empty (immediately-done) stream response — used when only the request body matters. */
function emptyStream(): Record<string, unknown> {
  return {
    ok: true,
    status: 200,
    headers: new Headers(),
    body: {
      getReader: () => ({
        read: vi.fn().mockResolvedValue({ done: true, value: undefined }),
        releaseLock: vi.fn(),
      }),
    },
  }
}

/** A minimal non-OK Response. */
function errorResponse(status: number, body: string): Record<string, unknown> {
  return {
    ok: false,
    status,
    statusText: `Status ${status}`,
    text: vi.fn().mockResolvedValue(body),
    json: vi.fn().mockRejectedValue(new Error('not json')),
    headers: new Headers(),
    body: null,
  }
}

const minimalParams = { messages: [{ role: 'user' as const, content: 'Hello' }] }

// ===========================================================================
// Streaming, request mapping, non-streaming (real timers)
// ===========================================================================

describe('GoogleAIProvider — streaming + request mapping', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', mockFetch)
    vi.clearAllMocks()
  })
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  const provider = createProvider({ apiKey: 'test-key', baseUrl: 'https://test.api' })
  const bodyOf = () =>
    JSON.parse((mockFetch.mock.calls[0] as [string, RequestInit])[1].body as string)
  const urlOf = () => (mockFetch.mock.calls[0] as [string, RequestInit])[0]

  it('streams text chunks, a tool_use (with tool_use_start), a usage snapshot, then done', async () => {
    mockFetch.mockResolvedValue(
      streamRaw([
        sse({ candidates: [{ content: { role: 'model', parts: [{ text: 'Hello ' }] } }] }),
        sse({ candidates: [{ content: { role: 'model', parts: [{ text: 'world' }] } }] }),
        sse({
          candidates: [
            {
              content: {
                role: 'model',
                parts: [{ functionCall: { name: 'write_file', args: { path: 'a.ts' } } }],
              },
            },
          ],
        }),
        sse({
          candidates: [{ content: { role: 'model', parts: [] }, finishReason: 'STOP' }],
          usageMetadata: {
            promptTokenCount: 12,
            candidatesTokenCount: 7,
            cachedContentTokenCount: 3,
          },
        }),
      ]),
    )

    const events = await collectEvents(provider.chat(minimalParams))

    // Text
    const texts = events.filter((e) => e.type === 'text').map((e) => e.content)
    expect(texts).toEqual(['Hello ', 'world'])

    // Tool: start surfaces before the complete call; both share a synthesized id.
    const start = events.find((e) => e.type === 'tool_use_start')!
    const use = events.find((e) => e.type === 'tool_use')!
    expect(start).toMatchObject({ type: 'tool_use_start', name: 'write_file' })
    expect(use).toMatchObject({ type: 'tool_use', name: 'write_file', input: { path: 'a.ts' } })
    expect(use.id).toBe(start.id)
    expect(events.findIndex((e) => e.type === 'tool_use_start')).toBeLessThan(
      events.findIndex((e) => e.type === 'tool_use'),
    )

    // Usage snapshot + final done carry identical counts, as DISJOINT buckets:
    // Gemini's promptTokenCount (12) INCLUDES cachedContentTokenCount (3), so the
    // reported inputTokens is the uncached remainder (9). Passing 12 through raw
    // billed those 3 twice — full input rate plus cache-read rate.
    const usageEvt = events.find((e) => e.type === 'usage')!
    const doneEvt = events.find((e) => e.type === 'done')!
    const expectedUsage = { inputTokens: 9, outputTokens: 7, cacheReadInputTokens: 3 }
    expect(usageEvt.usage).toEqual(expectedUsage)
    expect(doneEvt.usage).toEqual(expectedUsage)

    // Every read produced an event → no silent keep_alives here.
    expect(events.some((e) => e.type === 'keep_alive')).toBe(false)
    // done is last.
    expect(events[events.length - 1].type).toBe('done')
  })

  it('bills every search query: server-side toolCall rounds, not only the last grounding set', async () => {
    // Shapes from the live API (2026-09-25): with function tools present,
    // each round of searching arrives as a GOOGLE_SEARCH_WEB toolCall part,
    // and groundingMetadata lists only the final round's queries.
    const searchCall = (queries: string[]) =>
      sse({
        candidates: [
          {
            content: {
              role: 'model',
              parts: [{ toolCall: { toolType: 'GOOGLE_SEARCH_WEB', args: { queries } } }],
            },
          },
        ],
        usageMetadata: { promptTokenCount: 5 },
      })
    mockFetch.mockResolvedValue(
      streamRaw([
        searchCall(['a', 'b', 'c']),
        sse({ candidates: [{ content: { role: 'model', parts: [{ toolResponse: {} }] } }] }),
        searchCall(['d', 'e']),
        sse({
          candidates: [
            {
              content: { role: 'model', parts: [{ text: 'answer' }] },
              groundingMetadata: { webSearchQueries: ['d', 'e'] },
            },
          ],
          usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 4 },
        }),
      ]),
    )
    const events = await collectEvents(provider.chat(minimalParams))
    // The server-side parts surface nothing to the caller.
    expect(events.filter((e) => e.type === 'tool_use')).toEqual([])
    expect(events.at(-1)).toMatchObject({ type: 'done', usage: { webSearchRequests: 5 } })
  })

  it('counts groundingMetadata queries when no toolCall parts are sent (no function tools)', async () => {
    mockFetch.mockResolvedValue(
      streamRaw([
        sse({
          candidates: [
            {
              content: { role: 'model', parts: [{ text: 'answer' }] },
              groundingMetadata: { webSearchQueries: ['x', 'y', 'z'] },
            },
          ],
          usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 4 },
        }),
      ]),
    )
    const events = await collectEvents(provider.chat(minimalParams))
    expect(events.at(-1)).toMatchObject({ type: 'done', usage: { webSearchRequests: 3 } })
  })

  it('reports no webSearchRequests when nothing was searched', async () => {
    mockFetch.mockResolvedValue(
      streamRaw([
        sse({
          candidates: [{ content: { role: 'model', parts: [{ text: 'hi' }] } }],
          usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 1 },
        }),
      ]),
    )
    const events = await collectEvents(provider.chat(minimalParams))
    expect(events.at(-1)?.usage).not.toHaveProperty('webSearchRequests')
  })

  it('emits keep_alive for a chunk that produces no ChatEvent (SSE ping)', async () => {
    mockFetch.mockResolvedValue(
      streamRaw([
        ': keepalive ping\n', // comment line — not a `data:` event
        sse({ candidates: [{ content: { role: 'model', parts: [{ text: 'hi' }] } }] }),
      ]),
    )

    const events = await collectEvents(provider.chat(minimalParams))

    expect(events.some((e) => e.type === 'keep_alive')).toBe(true)
    expect(events.some((e) => e.type === 'text' && e.content === 'hi')).toBe(true)
  })

  it('emits thinking for parts flagged thought:true', async () => {
    mockFetch.mockResolvedValue(
      streamRaw([
        sse({
          candidates: [
            { content: { role: 'model', parts: [{ text: 'pondering', thought: true }] } },
          ],
        }),
        sse({ candidates: [{ content: { role: 'model', parts: [{ text: 'answer' }] } }] }),
      ]),
    )

    const events = await collectEvents(provider.chat(minimalParams))
    expect(events.find((e) => e.type === 'thinking')).toMatchObject({ content: 'pondering' })
    expect(events.find((e) => e.type === 'text')).toMatchObject({ content: 'answer' })
  })

  it('surfaces a mid-stream Gemini error chunk as an error event and STOPS (no misleading done)', async () => {
    // Regression: Gemini can deliver a mid-stream error chunk shaped
    // { error: { code, message, status } } (e.g. RESOURCE_EXHAUSTED during high
    // load). It has no `candidates`, so it used to match no branch and be
    // silently dropped — the stream fell through to a `done` and reported the
    // truncated turn as a successful completion, so the consumer's overload/
    // retry recovery never fired.
    mockFetch.mockResolvedValue(
      streamRaw([
        sse({ candidates: [{ content: { role: 'model', parts: [{ text: 'partial' }] } }] }),
        sse({
          error: {
            code: 429,
            message: 'Resource has been exhausted',
            status: 'RESOURCE_EXHAUSTED',
          },
        }),
        // A trailing content chunk that must NOT be reached once the error stops the stream.
        sse({ candidates: [{ content: { role: 'model', parts: [{ text: 'unreachable' }] } }] }),
      ]),
    )

    const events = await collectEvents(provider.chat(minimalParams))

    // Any partial content already streamed is preserved.
    expect(events.find((e) => e.type === 'text')).toMatchObject({ content: 'partial' })
    // The error is surfaced with the rate-limit message + shared errorKey.
    const errorEvt = events.find((e) => e.type === 'error')!
    expect(errorEvt).toMatchObject({
      type: 'error',
      message: 'AI rate limit exceeded. Please try again shortly.',
      errorKey: 'ai.error.apiError',
    })
    // No misleading `done` after the error, and no content from the trailing chunk.
    expect(events.some((e) => e.type === 'done')).toBe(false)
    expect(events.some((e) => e.type === 'text' && e.content === 'unreachable')).toBe(false)
    // The error is the LAST event.
    expect(events[events.length - 1].type).toBe('error')
  })

  it('targets the streaming endpoint with alt=sse and authenticates through headers', async () => {
    mockFetch.mockResolvedValue(emptyStream())
    await collectEvents(provider.chat(minimalParams))
    expect(urlOf()).toBe('https://test.api/models/gemini-helium:streamGenerateContent?alt=sse')
    expect(mockFetch.mock.calls[0][1]).toMatchObject({
      headers: { 'X-Goog-Api-Key': 'test-key' },
      redirect: 'error',
    })
  })

  it('allows a keyless custom endpoint and omits the authentication header', async () => {
    const keyless = createProvider({ baseUrl: 'https://gemini.local-proxy.test' })
    mockFetch.mockResolvedValue(emptyStream())
    await collectEvents(keyless.chat(minimalParams))
    expect(urlOf()).toBe(
      'https://gemini.local-proxy.test/models/gemini-helium:streamGenerateContent?alt=sse',
    )
    expect(mockFetch.mock.calls[0][1]?.headers).not.toHaveProperty('X-Goog-Api-Key')
  })

  it('maps system→systemInstruction, roles, tools, toolChoice, and generationConfig', async () => {
    mockFetch.mockResolvedValue(emptyStream())
    await collectEvents(
      provider.chat({
        system: 'You are helpful',
        messages: [
          { role: 'user', content: 'Hi' },
          {
            role: 'assistant',
            content: [{ type: 'tool_use', id: 't1', name: 'search', input: { q: 'x' } }],
          },
          {
            role: 'user',
            content: [{ type: 'tool_result', tool_use_id: 't1', content: 'result text' }],
          },
        ],
        tools: [
          {
            name: 'search',
            description: 'Search the web',
            parameters: {
              type: 'object',
              properties: { q: { type: 'string' } },
              required: ['q'],
            },
            execute: vi.fn(),
          },
        ],
        toolChoice: 'required',
        temperature: 0.3,
        maxTokens: 2048,
      }),
    )

    const body = bodyOf()
    expect(body.systemInstruction).toEqual({ parts: [{ text: 'You are helpful' }] })
    // Roles: user→user, assistant→model.
    expect(body.contents[0]).toEqual({ role: 'user', parts: [{ text: 'Hi' }] })
    expect(body.contents[1].role).toBe('model')
    // A call with no Gemini signature (history Gemini did not produce) gets
    // Google's placeholder — without one Gemini 3.x rejects the replay.
    expect(body.contents[1].parts[0]).toEqual({
      functionCall: { name: 'search', args: { q: 'x' } },
      thoughtSignature: 'skip_thought_signature_validator',
    })
    // tool_result → functionResponse, name recovered from the earlier tool_use id.
    expect(body.contents[2].role).toBe('user')
    expect(body.contents[2].parts[0]).toEqual({
      functionResponse: { name: 'search', response: { result: 'result text' } },
    })
    // Tools → single-entry functionDeclarations, parameters passed through.
    expect(body.tools[0].functionDeclarations[0]).toEqual({
      name: 'search',
      description: 'Search the web',
      parameters: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] },
    })
    // toolChoice 'required' → ANY.
    expect(body.toolConfig.functionCallingConfig).toEqual({ mode: 'ANY' })
    // temperature + maxTokens → generationConfig.
    expect(body.generationConfig).toEqual({ temperature: 0.3, maxOutputTokens: 2048 })
  })

  it('surfaces a functionCall part thoughtSignature as the tool_use signature', async () => {
    mockFetch.mockResolvedValue(
      streamRaw([
        sse({
          candidates: [
            {
              content: {
                role: 'model',
                parts: [
                  {
                    functionCall: { name: 'read_file', args: { path: 'a.ts' } },
                    thoughtSignature: 'sig-abc',
                  },
                ],
              },
            },
          ],
        }),
      ]),
    )
    const events = await collectEvents(
      provider.chat({
        model: 'gemini-3.1-pro-preview',
        messages: [{ role: 'user', content: 'go' }],
      }),
    )
    const toolUse = events.find((e) => e.type === 'tool_use') as {
      signature?: string
    }
    // Gemini 3.x requires this token echoed on replay — dropping it here is
    // what 400'd the whole agentic loop ("missing a thought_signature").
    expect(toolUse.signature).toBe('sig-abc')
  })

  it('replays a tool_use block signature as a part-level thoughtSignature', async () => {
    mockFetch.mockResolvedValue(emptyStream())
    await collectEvents(
      provider.chat({
        model: 'gemini-3.1-pro-preview',
        messages: [
          { role: 'user', content: 'go' },
          {
            role: 'assistant',
            content: [
              {
                type: 'tool_use',
                id: 'call_1',
                name: 'read_file',
                input: { path: 'a.ts' },
                signature: 'sig-abc',
              },
            ],
          },
          {
            role: 'user',
            content: [{ type: 'tool_result', tool_use_id: 'call_1', content: 'ok' }],
          },
        ],
      }),
    )
    const body = bodyOf()
    expect(body.contents[1].parts[0]).toEqual({
      functionCall: { name: 'read_file', args: { path: 'a.ts' } },
      thoughtSignature: 'sig-abc',
    })
  })

  it('replaces another provider’s signature with the placeholder (mid-conversation model switch)', async () => {
    mockFetch.mockResolvedValue(emptyStream())
    await collectEvents(
      provider.chat({
        model: 'gemini-3.1-pro-preview',
        messages: [
          { role: 'user', content: 'go' },
          {
            role: 'assistant',
            content: [
              {
                type: 'tool_use',
                id: 'call_1',
                name: 'read_file',
                input: {},
                // An OpenAI replay payload: not base64, so Gemini would 400 on it.
                signature: 'openai-responses-items:v1:{"model":"gpt-6-luna","items":[]}',
              },
            ],
          },
          {
            role: 'user',
            content: [{ type: 'tool_result', tool_use_id: 'call_1', content: 'ok' }],
          },
        ],
      }),
    )
    expect(bodyOf().contents[1].parts[0].thoughtSignature).toBe('skip_thought_signature_validator')
  })

  it('prefers thinking.effort as thinkingLevel and never sends the budget alongside', async () => {
    mockFetch.mockResolvedValue(emptyStream())
    await collectEvents(
      provider.chat({
        model: 'gemini-3.1-pro-preview',
        messages: [{ role: 'user', content: 'go' }],
        thinking: { type: 'enabled', budgetTokens: 10_000, effort: 'medium' },
      }),
    )
    // thinkingLevel + thinkingBudget together is a 400 upstream ("only one of
    // thinking budget and thinking level") — and before this the effort was
    // silently dropped, making the user's effort picker a no-op on Gemini.
    expect(bodyOf().generationConfig.thinkingConfig).toEqual({
      includeThoughts: true,
      thinkingLevel: 'medium',
    })
  })

  it('falls back to thinkingBudget when no native effort is resolved', async () => {
    mockFetch.mockResolvedValue(emptyStream())
    await collectEvents(
      provider.chat({
        model: 'gemini-3.1-pro-preview',
        messages: [{ role: 'user', content: 'go' }],
        thinking: { type: 'enabled', budgetTokens: 10_000 },
      }),
    )
    expect(bodyOf().generationConfig.thinkingConfig).toEqual({
      includeThoughts: true,
      thinkingBudget: 10_000,
    })
  })

  it('forwards the google_search server tool, with the server-side-invocations flag when function tools ride along', async () => {
    mockFetch.mockResolvedValue(emptyStream())
    await collectEvents(
      provider.chat({
        model: 'gemini-3.1-pro-preview',
        messages: [{ role: 'user', content: 'go' }],
        tools: [
          {
            name: 'search',
            description: 'Search',
            parameters: { type: 'object', properties: {} },
            execute: vi.fn(),
          },
        ],
        serverTools: [{ type: 'google_search', name: 'web_search' }],
      }),
    )
    const body = bodyOf()
    expect(body.tools).toHaveLength(2)
    expect(body.tools[1]).toEqual({ google_search: {} })
    // Without this flag, built-ins + functionDeclarations together are a 400
    // ("enable tool_config.include_server_side_tool_invocations").
    expect(body.toolConfig.includeServerSideToolInvocations).toBe(true)
  })

  it('sends google_search alone without the flag, and drops unknown server-tool types', async () => {
    mockFetch.mockResolvedValue(emptyStream())
    await collectEvents(
      provider.chat({
        model: 'gemini-3.1-pro-preview',
        messages: [{ role: 'user', content: 'go' }],
        serverTools: [
          { type: 'google_search', name: 'web_search' },
          { type: 'web_search_20260209', name: 'web_search' },
        ],
      }),
    )
    const body = bodyOf()
    // Only the Gemini-native built-in survives; an unknown type in tools fails
    // the whole request upstream (the glm-5.3-flash bug class).
    expect(body.tools).toEqual([{ google_search: {} }])
    expect(body.toolConfig).toBeUndefined()
  })

  it("maps a { type: 'tool', name } toolChoice to ANY + allowedFunctionNames", async () => {
    mockFetch.mockResolvedValue(emptyStream())
    await collectEvents(
      provider.chat({
        ...minimalParams,
        tools: [
          {
            name: 'commit',
            description: 'Commit',
            parameters: { type: 'object' },
            execute: vi.fn(),
          },
        ],
        toolChoice: { type: 'tool', name: 'commit' },
      }),
    )
    expect(bodyOf().toolConfig.functionCallingConfig).toEqual({
      mode: 'ANY',
      allowedFunctionNames: ['commit'],
    })
  })

  it("maps toolChoice 'auto' to mode AUTO", async () => {
    mockFetch.mockResolvedValue(emptyStream())
    await collectEvents(
      provider.chat({
        ...minimalParams,
        tools: [{ name: 'x', description: 'x', parameters: { type: 'object' }, execute: vi.fn() }],
        toolChoice: 'auto',
      }),
    )
    expect(bodyOf().toolConfig.functionCallingConfig).toEqual({ mode: 'AUTO' })
  })

  it('maps image/document content blocks to inlineData', async () => {
    mockFetch.mockResolvedValue(emptyStream())
    await collectEvents(
      provider.chat({
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: 'look' },
              { type: 'image', mediaType: 'image/png', data: 'AAAA' },
              { type: 'document', mediaType: 'application/pdf', data: 'BBBB' },
            ],
          },
        ],
      }),
    )
    const parts = bodyOf().contents[0].parts
    expect(parts[0]).toEqual({ text: 'look' })
    expect(parts[1]).toEqual({ inlineData: { mimeType: 'image/png', data: 'AAAA' } })
    expect(parts[2]).toEqual({ inlineData: { mimeType: 'application/pdf', data: 'BBBB' } })
  })

  it('adds thinkingConfig only for a thinking-capable model, never for gemini-2.0-flash', async () => {
    // 2.5 model → thinkingConfig present.
    mockFetch.mockResolvedValue(emptyStream())
    await collectEvents(
      provider.chat({
        ...minimalParams,
        model: 'gemini-2.5-flash',
        thinking: { type: 'enabled', budgetTokens: 4096 },
      }),
    )
    expect(bodyOf().generationConfig.thinkingConfig).toEqual({
      includeThoughts: true,
      thinkingBudget: 4096,
    })

    // 2.0-flash → thinkingConfig omitted (it would 400).
    mockFetch.mockClear()
    mockFetch.mockResolvedValue(emptyStream())
    await collectEvents(
      provider.chat({
        ...minimalParams,
        model: 'gemini-2.0-flash',
        thinking: { type: 'enabled', budgetTokens: 4096 },
      }),
    )
    expect(bodyOf().generationConfig ?? {}).not.toHaveProperty('thinkingConfig')
  })

  it('sends thinkingLevel on gemini-helium, the default model, which carries no version number', async () => {
    // The allow-list matches by VERSION, and gemini-helium has none: without
    // its own alternative every effort level the catalog offers on it was
    // silently dropped and the model ran at its own default (2026-12-18).
    mockFetch.mockResolvedValue(emptyStream())
    await collectEvents(
      provider.chat({
        ...minimalParams,
        thinking: { type: 'enabled', budgetTokens: 10_000, effort: 'minimal' },
      }),
    )
    expect(urlOf()).toContain('/models/gemini-helium:')
    expect(bodyOf().generationConfig.thinkingConfig).toEqual({
      includeThoughts: true,
      thinkingLevel: 'minimal',
    })
  })

  it('parses a non-streaming response (:generateContent, key in query)', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Headers(),
      json: vi.fn().mockResolvedValue({
        candidates: [
          {
            content: {
              role: 'model',
              parts: [{ text: 'Done' }, { functionCall: { name: 'f', args: { a: 1 } } }],
            },
          },
        ],
        usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 2 },
      }),
    })

    const events = await collectEvents(provider.chat({ ...minimalParams, stream: false }))

    expect(urlOf()).toBe('https://test.api/models/gemini-helium:generateContent')
    expect(events.find((e) => e.type === 'text')).toMatchObject({ content: 'Done' })
    expect(events.find((e) => e.type === 'tool_use')).toMatchObject({
      name: 'f',
      input: { a: 1 },
    })
    expect(events.find((e) => e.type === 'done')!.usage).toEqual({
      inputTokens: 5,
      outputTokens: 2,
    })
  })

  it('honours the default base URL when none is configured', async () => {
    const prev = process.env.GOOGLE_AI_BASE_URL
    delete process.env.GOOGLE_AI_BASE_URL
    try {
      mockFetch.mockResolvedValue(emptyStream())
      const p = createProvider({ apiKey: 'test-key' })
      await collectEvents(p.chat(minimalParams))
      expect(urlOf()).toBe(
        'https://generativelanguage.googleapis.com/v1beta/models/gemini-helium:streamGenerateContent?alt=sse',
      )
    } finally {
      if (prev === undefined) delete process.env.GOOGLE_AI_BASE_URL
      else process.env.GOOGLE_AI_BASE_URL = prev
    }
  })
})

// ===========================================================================
// System-role message folding — Gemini takes the system prompt in the
// top-level `systemInstruction` field only, never as an inline message, so a
// `role: 'system'` ChatMessage must be folded into that field instead of
// being dropped.
// ===========================================================================

describe('GoogleAIProvider — system-role message folding', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', mockFetch)
    vi.clearAllMocks()
  })
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  const provider = createProvider({ apiKey: 'test-key', baseUrl: 'https://test.api' })
  const bodyOf = () =>
    JSON.parse((mockFetch.mock.calls[0] as [string, RequestInit])[1].body as string)

  /** Drains one streaming call and returns the JSON request body. */
  async function sentBody(params: {
    messages: Array<{ role: string; content: unknown }>
    system?: string
  }): Promise<Record<string, unknown>> {
    mockFetch.mockResolvedValue(emptyStream())
    await collectEvents(provider.chat({ ...params }))
    return bodyOf()
  }

  it('folds a system-role message into systemInstruction when no system parameter is given', async () => {
    const body = await sentBody({
      messages: [
        { role: 'system', content: 'Answer with one word.' },
        { role: 'user', content: 'hello' },
      ],
    })
    expect(body.systemInstruction).toEqual({ parts: [{ text: 'Answer with one word.' }] })
    expect(body.contents).toEqual([{ role: 'user', parts: [{ text: 'hello' }] }])
  })

  it('puts the system parameter first and the system-role message text after it', async () => {
    const body = await sentBody({
      system: 'Be brief.',
      messages: [
        { role: 'user', content: 'pick a color' },
        { role: 'system', content: 'Answer only in French.' },
        { role: 'user', content: 'hello' },
      ],
    })
    expect(body.systemInstruction).toEqual({
      parts: [{ text: 'Be brief.\n\nAnswer only in French.' }],
    })
    expect(body.contents).toEqual([
      { role: 'user', parts: [{ text: 'pick a color' }] },
      { role: 'user', parts: [{ text: 'hello' }] },
    ])
  })

  it('folds the text parts of a system-role message carrying content blocks (non-text blocks skipped)', async () => {
    const body = await sentBody({
      messages: [
        {
          role: 'system',
          content: [
            { type: 'text', text: 'Rules apply.' },
            { type: 'document', mediaType: 'application/pdf', data: 'x' },
            { type: 'text', text: 'Be honest.' },
          ],
        },
        { role: 'user', content: 'hello' },
      ],
    })
    expect(body.systemInstruction).toEqual({ parts: [{ text: 'Rules apply.\n\nBe honest.' }] })
    expect(body.contents).toEqual([{ role: 'user', parts: [{ text: 'hello' }] }])
  })

  it('sends no systemInstruction when neither a system parameter nor a system-role message is given', async () => {
    const body = await sentBody({ messages: [{ role: 'user', content: 'hello' }] })
    expect(body).not.toHaveProperty('systemInstruction')
    expect(body.contents).toEqual([{ role: 'user', parts: [{ text: 'hello' }] }])
  })
})

// ===========================================================================
// Errors, retries, abort (fake timers so retry backoff resolves)
// ===========================================================================

describe('GoogleAIProvider — errors, retries, abort', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', mockFetch)
    vi.useFakeTimers()
    vi.clearAllMocks()
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  const provider = createProvider({ apiKey: 'test-key', baseUrl: 'https://test.api' })

  it('non-OK HTTP (a plain 400, not context-length) emits a distinct non-retryable error event and returns gracefully (no throw)', async () => {
    // Regression: every non-context-length 400 used to fall through to the
    // same generic message as a genuinely retryable 5xx — a permanently
    // invalid request (bad model, malformed schema) sounds retryable,
    // sending an executor into a retry loop that can never succeed.
    mockFetch.mockResolvedValue(
      errorResponse(400, JSON.stringify({ error: { message: 'model xyz not found' } })),
    )

    // collectEvents rejects if the generator throws — so a clean resolution here
    // proves the generator RETURNS after emitting the error event (mirrors the
    // sibling providers; molecule-dev's chat-handler routes emitted error events
    // through its `case 'error':` branch, distinct from its outer try/catch).
    const events = await collectEvents(provider.chat(minimalParams))

    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      type: 'error',
      message: 'AI request was invalid — check the model and request parameters.',
      errorKey: 'ai.error.apiError',
    })
    expect(events[0].message).not.toBe('AI service error. Please try again.')
  })

  it.each([404, 422])(
    'HTTP %i (retired/unknown model or invalid entity) yields non-retryable invalid-request message',
    async (status) => {
      mockFetch.mockResolvedValue(
        errorResponse(status, JSON.stringify({ error: { message: 'model not found' } })),
      )

      const events = await collectEvents(provider.chat(minimalParams))

      expect(events).toHaveLength(1)
      expect(events[0]).toMatchObject({
        type: 'error',
        message: 'AI request was invalid — check the model and request parameters.',
        errorKey: 'ai.error.apiError',
      })
      expect(events[0].message).not.toBe('AI service error. Please try again.')
    },
  )

  it('500 with no matching detail still falls through to the generic overloaded/service-error branches', async () => {
    mockFetch.mockResolvedValue(
      errorResponse(418, JSON.stringify({ error: { message: 'teapot' } })),
    )

    const events = await collectEvents(provider.chat(minimalParams))

    // A status not otherwise handled (not 400/401/403/429/500/503) must not be
    // swallowed by the new 400-specific branch.
    expect(events[0].message).toBe('AI service error. Please try again.')
  })

  it('401/403 maps to a configuration error and does not leak the raw body', async () => {
    mockFetch.mockResolvedValue(
      errorResponse(403, JSON.stringify({ error: { message: 'API key AIzaSECRET is invalid' } })),
    )

    const events = await collectEvents(provider.chat(minimalParams))

    expect(events[0].message).toBe('AI service configuration error.')
    expect(events[0].message).not.toContain('AIzaSECRET')
    expect(events[0].errorKey).toBe('ai.error.apiError')
  })

  it('400 context-length error maps to the "too long" message', async () => {
    mockFetch.mockResolvedValue(
      errorResponse(
        400,
        JSON.stringify({ error: { message: 'The input token count exceeds the maximum' } }),
      ),
    )
    const events = await collectEvents(provider.chat(minimalParams))
    expect(events[0].message).toContain('too long')
  })

  it('retries 429 then, on exhaustion, emits an error event and returns (no throw)', async () => {
    mockFetch.mockResolvedValue(
      errorResponse(429, JSON.stringify({ error: { message: 'RESOURCE_EXHAUSTED' } })),
    )

    const promise = collectEvents(provider.chat(minimalParams))
    await vi.advanceTimersByTimeAsync(60_000) // exhaust backoff delays
    const events = await promise

    // 1 initial + 3 retries.
    expect(mockFetch).toHaveBeenCalledTimes(4)
    expect(events).toHaveLength(1)
    expect(events[0].message).toBe('AI rate limit exceeded. Please try again shortly.')
    expect(events[0].errorKey).toBe('ai.error.apiError')
  })

  it('reports the upstream reason on an ordinary 429 that is still retried', async () => {
    // Google answers 429 with `RESOURCE_EXHAUSTED` for an ordinary rate limit
    // AND an exhausted quota (the docs tell them apart only by message text),
    // so the reason is reported but the retry budget is kept.
    mockFetch.mockImplementation(() =>
      Promise.resolve(
        errorResponse(
          429,
          JSON.stringify({
            error: {
              code: 429,
              message: 'Resource has been exhausted (e.g. check quota).',
              status: 'RESOURCE_EXHAUSTED',
            },
          }),
        ),
      ),
    )

    const rateLimits: unknown[] = []
    const listening = createProvider({
      apiKey: '[REDACTED]',
      baseUrl: 'https://test.api',
      onRateLimit: (event) => rateLimits.push(event),
    })
    const promise = collectEvents(listening.chat(minimalParams))
    await vi.advanceTimersByTimeAsync(60_000)
    const events = await promise

    // An ordinary rate limit keeps its budget: 1 initial + 3 retries.
    expect(mockFetch).toHaveBeenCalledTimes(4)
    expect(rateLimits[0]).toMatchObject({
      status: 429,
      willRetry: true,
      upstreamError: {
        type: 'RESOURCE_EXHAUSTED',
        message: 'Resource has been exhausted (e.g. check quota).',
      },
    })
    expect(events[0].message).toBe('AI rate limit exceeded. Please try again shortly.')
  })

  it('reads each rejected 429 body exactly once — a final 429 still yields the error event, not a "body already used" throw', async () => {
    // One single-use body per attempt: the FIRST text() consumes it, any later
    // text() on the same object rejects — the shape a real undici body has.
    // Each attempt's read is recorded so the test can prove the loop consumed
    // every rejected body (an unread one pins its connection) and that the
    // error path never asked for it a second time.
    const texts: Array<ReturnType<typeof vi.fn>> = []
    mockFetch.mockImplementation(() => {
      const text = vi.fn().mockResolvedValue(
        JSON.stringify({
          error: { code: 429, message: 'slow down', status: 'RESOURCE_EXHAUSTED' },
        }),
      )
      texts.push(text)
      return Promise.resolve({
        ok: false,
        status: 429,
        statusText: 'Too Many Requests',
        text,
        json: vi.fn().mockRejectedValue(new Error('not json')),
        headers: new Headers(),
        body: null,
      })
    })

    const promise = collectEventsCatch(provider.chat(minimalParams))
    await vi.advanceTimersByTimeAsync(60_000)
    const { events, error } = await promise

    expect(mockFetch).toHaveBeenCalledTimes(4)
    // Every rejected response's body was consumed exactly once — none pins its
    // connection, none is re-read.
    expect(texts).toHaveLength(4)
    for (const text of texts) expect(text).toHaveBeenCalledTimes(1)
    expect(error).toBeNull()
    expect(events).toHaveLength(1)
    expect(events[0].message).toBe('AI rate limit exceeded. Please try again shortly.')
  })

  it('an HTTP-date Retry-After falls back to exponential backoff instead of a ~0ms retry', async () => {
    // Regression: parseInt() on an HTTP-date Retry-After ('Wed, 21 Oct ...
    // GMT') yields NaN, and setTimeout(resolve, NaN) coerces to a ~0ms delay
    // — the 429 backoff degraded to rapid-fire retries.
    mockFetch
      .mockResolvedValueOnce({
        ok: false,
        status: 429,
        statusText: 'Too Many Requests',
        text: vi.fn().mockResolvedValue('{}'),
        json: vi.fn().mockRejectedValue(new Error('not json')),
        headers: new Headers({ 'retry-after': 'Wed, 21 Oct 2026 07:28:00 GMT' }),
        body: null,
      })
      .mockResolvedValue(emptyStream())

    const promise = collectEvents(provider.chat(minimalParams))

    // A NaN-degraded delay would already have retried well before 500ms; the
    // exponential-backoff fallback (attempt 0 = 1000ms) must not have.
    await vi.advanceTimersByTimeAsync(500)
    expect(mockFetch).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(2_000)
    await promise
    expect(mockFetch).toHaveBeenCalledTimes(2)
  })

  it('a non-abort stream error emits an error event and returns (no throw)', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Headers(),
      body: {
        getReader: () => ({
          read: vi.fn().mockRejectedValue(new Error('connection reset mid-stream')),
          releaseLock: vi.fn(),
        }),
      },
    })

    const events = await collectEvents(provider.chat(minimalParams))

    expect(events.some((e) => e.type === 'error' && e.errorKey === 'ai.error.apiError')).toBe(true)
    // No `done` after a stream failure.
    expect(events.some((e) => e.type === 'done')).toBe(false)
  })

  it('forwards the caller-provided abort signal to fetch', async () => {
    const controller = new AbortController()
    mockFetch.mockResolvedValue(emptyStream())

    await collectEvents(provider.chat({ ...minimalParams, signal: controller.signal }))

    const init = (mockFetch.mock.calls[0] as [string, RequestInit])[1]
    expect(init.signal).toBe(controller.signal)
  })

  it('sets a default timeout signal when the caller provides none', async () => {
    mockFetch.mockResolvedValue(emptyStream())
    await collectEvents(provider.chat(minimalParams))
    const init = (mockFetch.mock.calls[0] as [string, RequestInit])[1]
    expect(init.signal).toBeInstanceOf(AbortSignal)
    expect(init.signal!.aborted).toBe(false)
  })

  it('propagates an abort (fetch rejection) as a throw without an error event', async () => {
    // The CALLER's own abort stays the caller's to handle: a genuinely aborted
    // caller signal rethrows as-is, with no error event on their behalf. (A
    // request that dies while the caller's signal never aborted is a transport
    // failure — covered below, and it answers with the sanitized event.)
    const controller = new AbortController()
    controller.abort()
    const abortErr = new DOMException('This operation was aborted', 'AbortError')
    mockFetch.mockRejectedValue(abortErr)

    const { events, error } = await collectEventsCatch(
      provider.chat({ ...minimalParams, signal: controller.signal }),
    )

    // A deliberate abort is a clean disconnect — no error event, just propagation.
    expect(events).toHaveLength(0)
    expect(error).toBe(abortErr)
  })
})

// ===========================================================================
// Transport hardening — every failure phase answers with the sanitized error
// event; only the CALLER's own abort propagates (the Anthropic contract).
// ===========================================================================

describe('GoogleAIProvider — transport hardening', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', mockFetch)
    vi.useFakeTimers()
    vi.clearAllMocks()
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  const provider = createProvider({ apiKey: 'test-key', baseUrl: 'https://test.api' })

  // -- Pre-response transport failure --

  it('yields the sanitized error event when the request fails before any response arrives', async () => {
    // A transport failure BEFORE the headers — DNS, TLS, ECONNREFUSED, a proxy
    // cut — rejects `fetch` itself. Every other failure of chat() answers with
    // this sanitized event; the raw `TypeError: fetch failed` must not escape
    // the generator carrying no errorKey.
    mockFetch.mockRejectedValue(new TypeError('fetch failed'))

    const events = await collectEvents(provider.chat(minimalParams))

    expect(events).toHaveLength(1)
    expect(events[0]).toEqual({
      type: 'error',
      message: 'AI service error. Please try again.',
      errorKey: 'ai.error.apiError',
    })
    // One attempt: a request that never reached the API is not a retryable
    // rate-limit answer, and the retry loop never sees its status.
    expect(mockFetch).toHaveBeenCalledTimes(1)
  })

  it('types the provider DEFAULT timeout firing before the response as the sanitized error event', async () => {
    // The bond-owned 5-minute AbortSignal.timeout (no caller signal passed)
    // firing while awaiting the response headers is a deadline, not a caller
    // cancellation — it must answer with the error event, never a raw
    // TimeoutError.
    mockFetch.mockRejectedValue(
      new DOMException('The operation was aborted due to timeout', 'TimeoutError'),
    )

    const events = await collectEvents(provider.chat(minimalParams))

    expect(events.find((e) => e.type === 'error')).toMatchObject({
      type: 'error',
      errorKey: 'ai.error.apiError',
    })
  })

  // -- Mid-stream body death --

  it('a body that dies MID-STREAM yields the error event instead of a raw TypeError escaping the generator', async () => {
    // A connection reset / proxy cut after the 200 OK rejects reader.read();
    // the mid-stream catch answers with the sanitized event (pinned here).
    mockFetch.mockResolvedValue({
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

    const events = await collectEvents(provider.chat(minimalParams))

    expect(events.find((e) => e.type === 'error')).toMatchObject({
      type: 'error',
      message: 'AI service error. Please try again.',
      errorKey: 'ai.error.apiError',
    })
    expect(events.some((e) => e.type === 'done')).toBe(false)
  })

  it('the provider default timeout firing mid-stream yields the error event (the caller never aborted)', async () => {
    // The bond's OWN 5-minute timeout (no caller signal passed) rejecting a
    // mid-stream read is a deadline, not a cancellation: like every other
    // failure it must answer with the sanitized error event, never escape as a
    // raw TimeoutError.
    mockFetch.mockResolvedValue({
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

    const events = await collectEvents(provider.chat(minimalParams))

    expect(events.find((e) => e.type === 'error')).toMatchObject({
      type: 'error',
      errorKey: 'ai.error.apiError',
    })
    expect(events.some((e) => e.type === 'done')).toBe(false)
  })

  it('rethrows when the CALLER signal aborted mid-stream (the caller owns that abort)', async () => {
    const controller = new AbortController()
    mockFetch.mockResolvedValue({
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

    const { error } = await collectEventsCatch(
      provider.chat({ ...minimalParams, signal: controller.signal }),
    )
    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message).toMatch(/aborted/)
  })

  it('CANCELS the response body when a mid-stream error event stops the stream early', async () => {
    // The generator returns at the error event while the body still has unread
    // stream behind it. A live-but-unread body holds its connection out of the
    // pool until GC reclaims it — the unread remainder must be released.
    const cancel = vi.fn().mockResolvedValue(undefined)
    const releaseLock = vi.fn()
    const text =
      sse({ candidates: [{ content: { role: 'model', parts: [{ text: 'partial' }] } }] }) +
      sse({ error: { code: 429, message: 'exhausted', status: 'RESOURCE_EXHAUSTED' } })
    let sent = false
    mockFetch.mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Headers(),
      body: {
        getReader: () => ({
          read: () => {
            if (sent) return Promise.resolve({ done: true, value: undefined })
            sent = true
            return Promise.resolve({ done: false, value: new TextEncoder().encode(text) })
          },
          cancel,
          releaseLock,
        }),
      },
    })

    const events = await collectEvents(provider.chat(minimalParams))

    expect(events.find((e) => e.type === 'error')).toBeDefined()
    // The unread remainder of the body was released, then the lock dropped.
    expect(cancel).toHaveBeenCalledTimes(1)
    expect(releaseLock).toHaveBeenCalledTimes(1)
    expect(events.some((e) => e.type === 'done')).toBe(false)
  })

  // -- Terminal reads --

  it('a 2xx body that is not JSON (stream:false) yields an error event, not a thrown SyntaxError', async () => {
    // The non-streaming path parsed the success body with a bare json(): a
    // proxy/WAF interstitial on a 200 must yield the error event like every
    // other failure, not throw a raw SyntaxError out of the generator.
    mockFetch.mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Headers(),
      json: vi.fn().mockRejectedValue(new SyntaxError('Unexpected token < in JSON')),
    })

    const events = await collectEvents(provider.chat({ ...minimalParams, stream: false }))

    expect(events).toHaveLength(1)
    expect(events[0]).toEqual({
      type: 'error',
      message: 'AI service error. Please try again.',
      errorKey: 'ai.error.apiError',
    })
  })

  it('a non-2xx error body that dies mid-read yields an error event, not a thrown TypeError', async () => {
    // The error path reads the body with a bare `text()`: a connection reset
    // while the error document streams must not escape the generator as a raw
    // `TypeError: terminated`. The status is already known; an unreadable
    // detail may only downgrade the message. (A non-retried status, so the
    // terminal error path reads the body itself.)
    const response = errorResponse(401, '')
    ;(response.text as ReturnType<typeof vi.fn>).mockRejectedValue(new TypeError('terminated'))
    mockFetch.mockResolvedValue(response)

    const events = await collectEvents(provider.chat(minimalParams))

    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      type: 'error',
      message: 'AI service configuration error.',
      errorKey: 'ai.error.apiError',
    })
  })

  it.each([true, false])(
    'reads a rejected body only once and yields the error event when the provider deadline fires mid-read (stream=%s)',
    async (stream) => {
      // The bond's OWN default timeout (not the caller's) aborting while the
      // rejected 429 body streams is a deadline, not a cancellation: it must
      // lose only the reason and still yield the error event — the body is
      // disturbed, so the terminal path must not read it a second time.
      const deadline = new AbortController()
      const timeoutSpy = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal)
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"error":'))
          deadline.signal.addEventListener(
            'abort',
            () => controller.error(deadline.signal.reason),
            { once: true },
          )
        },
      })
      const response = new Response(body, { status: 429 })
      const nativeText = response.text.bind(response)
      let notifyRead!: () => void
      const readStarted = new Promise<void>((resolve) => {
        notifyRead = resolve
      })
      const text = vi.spyOn(response, 'text').mockImplementation(() => {
        notifyRead()
        return nativeText()
      })
      mockFetch.mockResolvedValue(response)

      try {
        const eventsPromise = collectEvents(provider.chat({ ...minimalParams, stream }))
        await readStarted
        deadline.abort(new DOMException('deadline-review-marker', 'TimeoutError'))
        const events = await eventsPromise

        expect(mockFetch).toHaveBeenCalledTimes(1)
        expect(text).toHaveBeenCalledTimes(1)
        expect(events).toEqual([
          expect.objectContaining({
            type: 'error',
            message: 'AI rate limit exceeded. Please try again shortly.',
          }),
        ])
      } finally {
        timeoutSpy.mockRestore()
      }
    },
  )

  // -- Abort during the retry backoff --

  it("rethrows the CALLER's abort during the backoff sleep, without reading the released body", async () => {
    // A caller who cancels while the bond sleeps out a 429 backoff must see
    // THEIR abort, not the discarded response's message ("AI rate limit
    // exceeded. Please try again shortly.") — the pre-response and mid-stream
    // phases already rethrow the caller's abort; the backoff is the same act.
    const controller = new AbortController()
    // A REAL Response: its body genuinely reads, so the retry loop consumes it
    // and the abort lands during the sleep, not during the read.
    mockFetch.mockImplementationOnce(async () => new Response('rate limited', { status: 429 }))
    mockFetch.mockImplementation(async () => {
      throw new Error('no retry fetch may follow the abort')
    })

    const eventsPromise = collectEventsCatch(
      provider.chat({ ...minimalParams, signal: controller.signal }),
    )
    // The assertion is attached BEFORE the abort: the rejection lands during
    // the timer advance below.
    await vi.advanceTimersByTimeAsync(0)
    controller.abort()

    const { events, error } = await eventsPromise
    // The abort itself, not a rate-limit event and not a raw TypeError.
    expect(events).toHaveLength(0)
    expect((error as Error).message).toMatch(/aborted/i)
    // One attempt: the abort ended the retry instead of issuing another fetch.
    expect(mockFetch).toHaveBeenCalledTimes(1)
  })

  it('drops the backoff abort listener once the backoff timer fires, so a reused caller signal accumulates none', async () => {
    // The backoff sleep must remove its abort listener when the timer wins: a
    // caller that passes one long-lived controller's signal across turns would
    // otherwise accumulate a dead listener per rate-limited retry, all of them
    // firing on the controller's eventual abort.
    const { getEventListeners } = await import('node:events')
    const controller = new AbortController()
    mockFetch
      .mockImplementationOnce(async () => new Response('rate limited', { status: 429 }))
      .mockResolvedValueOnce(emptyStream())

    const eventsPromise = collectEvents(
      provider.chat({ ...minimalParams, signal: controller.signal }),
    )
    // Run out the whole backoff (the timer path, not the abort path) and let
    // the retried request finish.
    await vi.advanceTimersByTimeAsync(60_000)
    const events = await eventsPromise

    expect(mockFetch).toHaveBeenCalledTimes(2)
    expect(events.at(-1)?.type).toBe('done')
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0)
  })

  it('does not arm the backoff timer when the caller aborted before the sleep began', async () => {
    // A signal that aborted BEFORE the sleep registers its listener never fires
    // another `abort` event, so the sleep must check `signal.aborted` up front
    // instead of sitting out the whole backoff waiting for an event that
    // cannot come.
    const controller = new AbortController()
    mockFetch.mockImplementationOnce(async () => {
      const response = new Response('rate limited', { status: 429 })
      const text = response.text.bind(response)
      response.text = async () => {
        controller.abort()
        await text()
        return JSON.stringify({ error: { code: 429, status: 'RESOURCE_EXHAUSTED' } })
      }
      return response
    })
    mockFetch.mockImplementation(async () => {
      throw new Error('no retry fetch may follow the abort')
    })

    const eventsPromise = collectEventsCatch(
      provider.chat({ ...minimalParams, signal: controller.signal }),
    )
    // Let the provider take the 429, read its body (aborting) and reach the
    // sleep — without advancing either fake timer.
    await vi.advanceTimersByTimeAsync(0)
    // Nothing may be counting down for a signal that has already aborted.
    expect(vi.getTimerCount()).toBe(0)

    const { events, error } = await eventsPromise
    // The caller's abort, not the discarded 429's rate-limit message.
    expect(events).toHaveLength(0)
    expect((error as Error).message).toMatch(/aborted/i)
    expect(mockFetch).toHaveBeenCalledTimes(1)
  })
})

// ===========================================================================
// Construction guard + secret registration
// ===========================================================================

describe('GoogleAIProvider — construction', () => {
  it('throws a clear error when GOOGLE_AI_API_KEY is missing', () => {
    const prev = process.env.GOOGLE_AI_API_KEY
    delete process.env.GOOGLE_AI_API_KEY
    try {
      expect(() => createProvider()).toThrow(/GOOGLE_AI_API_KEY/)
    } finally {
      if (prev === undefined) delete process.env.GOOGLE_AI_API_KEY
      else process.env.GOOGLE_AI_API_KEY = prev
    }
  })

  it('exposes the provider name "google"', () => {
    expect(createProvider({ apiKey: 'k' }).name).toBe('google')
  })
})

describe('secret registration', () => {
  it('registers GOOGLE_AI_API_KEY in the @molecule/api-secrets registry', async () => {
    await import('../index.js')
    const { getSecretDefinition } = await import('@molecule/api-secrets')
    expect(getSecretDefinition('GOOGLE_AI_API_KEY')).toBeDefined()
  })
})

// ---------------------------------------------------------------------------
// Per-call correlation — a reply is nameable to the request that asked for it
// ---------------------------------------------------------------------------
// 2026-10-16 (x0 `xr-molecule-flash-m87`): a conversation was handed a complete
// foreign completion on a stream whose own usage matched its context exactly,
// and nothing recorded which upstream response it was. Gemini names no
// per-response id of its own, so what is recorded here is our request id, the
// model version that served the answer, and the endpoint.
describe('chat() — per-call correlation', () => {
  beforeEach(() => {
    mockFetch.mockReset()
    vi.stubGlobal('fetch', mockFetch)
  })

  it('sends the caller’s request id and reports what served the answer on done', async () => {
    mockFetch.mockResolvedValue(
      streamRaw([
        sse({
          candidates: [{ content: { role: 'model', parts: [{ text: 'hi' }] } }],
          modelVersion: 'gemini-served-001',
        }),
      ]),
    )
    let done: { provider?: Record<string, string> } | undefined
    for await (const event of createProvider({
      apiKey: 'k',
      baseUrl: 'https://test.api',
    }).chat({
      messages: [{ role: 'user', content: 'hi' }],
      stream: true,
      requestId: 'req-abc',
    })) {
      if (event.type === 'done') done = event as unknown as { provider?: Record<string, string> }
    }
    const init = (mockFetch.mock.calls[0] as [string, RequestInit])[1]
    expect((init.headers as Record<string, string>)['X-Mol-Request-Id']).toBe('req-abc')
    expect(done?.provider).toEqual(
      expect.objectContaining({ requestId: 'req-abc', model: 'gemini-served-001' }),
    )
  })

  it('refuses a reply whose echoed identity is not ours, instead of streaming it on', async () => {
    mockFetch.mockResolvedValue(
      streamRaw([
        sse({
          user: 'mol_someone_else',
          candidates: [{ content: { role: 'model', parts: [{ text: 'theirs' }] } }],
        }),
      ]),
    )
    let sawText = false
    let sawError = false
    for await (const event of createProvider({
      apiKey: 'k',
      baseUrl: 'https://test.api',
    }).chat({
      messages: [{ role: 'user', content: 'hi' }],
      stream: true,
      requestId: 'req-abc',
      endUserId: 'mol_ours',
    })) {
      if (event.type === 'text') sawText = true
      if (event.type === 'error') sawError = true
    }
    expect(sawError).toBe(true)
    expect(sawText).toBe(false)
  })
})
