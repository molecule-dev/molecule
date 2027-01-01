import { getEventListeners } from 'node:events'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { AIProvider } from '@molecule/api-ai'

import { createProvider, OpenaiAIProvider } from '../provider.js'

/**
 * Build a mock `Response` that yields the supplied JSON for non-streaming
 * tests.
 */
function jsonResponse(
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  })
}

/**
 * Build a mock `Response` whose body streams the supplied SSE lines.
 */
function sseResponse(lines: string[]): Response {
  const encoder = new TextEncoder()
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const line of lines) controller.enqueue(encoder.encode(line + '\n'))
      controller.close()
    },
  })
  return new Response(body, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  })
}

const DOCUMENTED_QUOTA_CODES = [
  'insufficient_quota',
  'credit_balance_exhausted',
  'organization_spend_limit_exceeded',
  'project_spend_limit_exceeded',
  'organization_usage_limit_exceeded',
] as const

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn())
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('createProvider / constructor', () => {
  it('factory returns an OpenaiAIProvider instance', () => {
    const provider = createProvider({ apiKey: 'k' })
    expect(provider).toBeInstanceOf(OpenaiAIProvider)
    expect(provider.name).toBe('openai')
  })

  it('throws naming OPENAI_API_KEY when no key is configured (config or env)', () => {
    const prev = process.env.OPENAI_API_KEY
    delete process.env.OPENAI_API_KEY
    try {
      expect(() => createProvider()).toThrow(/OPENAI_API_KEY/)
    } finally {
      if (prev === undefined) delete process.env.OPENAI_API_KEY
      else process.env.OPENAI_API_KEY = prev
    }
  })

  it('reads apiKey from config when supplied', () => {
    const provider = createProvider({ apiKey: 'sk-test-123' })
    // We can't directly inspect the private field, but we can verify it's
    // used in the Authorization header during a chat() call (next test).
    expect(provider).toBeDefined()
  })

  it('falls back to OPENAI_API_KEY env when no config', () => {
    const prev = process.env.OPENAI_API_KEY
    process.env.OPENAI_API_KEY = 'env-key-456'
    try {
      const provider = createProvider()
      expect(provider).toBeInstanceOf(OpenaiAIProvider)
    } finally {
      // `process.env.X = undefined` coerces to the string "undefined" — a
      // truthy value that leaks into later tests as a bogus key. Delete instead.
      if (prev === undefined) delete process.env.OPENAI_API_KEY
      else process.env.OPENAI_API_KEY = prev
    }
  })

  it('defaults model to gpt-6-luna and maxTokens to 4096', () => {
    // Indirectly verified through the request body in the test below.
    const provider = createProvider({ apiKey: 'k' })
    expect(provider).toBeInstanceOf(OpenaiAIProvider)
  })

  it('honours OPENAI_BASE_URL env var', async () => {
    const prev = process.env.OPENAI_BASE_URL
    process.env.OPENAI_BASE_URL = 'https://gateway.broker'
    try {
      const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
      fetch.mockResolvedValue(
        jsonResponse(200, { choices: [{ message: { content: 'h' } }], usage: {} }),
      )
      const provider = createProvider({ apiKey: 'k' })
      for await (const _ of provider.chat({
        messages: [{ role: 'user', content: 'h' }],
        stream: false,
      })) {
        // drain
      }
      expect(fetch.mock.calls[0][0]).toBe('https://gateway.broker/v1/chat/completions')
    } finally {
      if (prev === undefined) delete process.env.OPENAI_BASE_URL
      else process.env.OPENAI_BASE_URL = prev
    }
  })

  it('config.baseUrl takes precedence over OPENAI_BASE_URL env var', async () => {
    const prev = process.env.OPENAI_BASE_URL
    process.env.OPENAI_BASE_URL = 'https://env.broker'
    try {
      const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
      fetch.mockResolvedValue(
        jsonResponse(200, { choices: [{ message: { content: 'h' } }], usage: {} }),
      )
      const provider = createProvider({ apiKey: 'k', baseUrl: 'https://config.broker' })
      for await (const _ of provider.chat({
        messages: [{ role: 'user', content: 'h' }],
        stream: false,
      })) {
        // drain
      }
      expect(fetch.mock.calls[0][0]).toBe('https://config.broker/v1/chat/completions')
    } finally {
      if (prev === undefined) delete process.env.OPENAI_BASE_URL
      else process.env.OPENAI_BASE_URL = prev
    }
  })
})

// The chat() suites below exercise the /v1/chat/completions transport; the
// default base URL selects /v1/responses, so they pin the endpoint explicitly.
// The Responses transport is covered in responses.test.ts.
describe('chat() — request shape', () => {
  it('POSTs to baseUrl + /v1/chat/completions with Authorization header', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(
      jsonResponse(200, { choices: [{ message: { content: 'hi' } }], usage: {} }),
    )

    const provider = createProvider({ apiKey: 'sk-abc', baseUrl: 'https://proxy.test' })
    for await (const _ of provider.chat({
      messages: [{ role: 'user', content: 'hello' }],
      stream: false,
    })) {
      // drain
    }

    expect(fetch).toHaveBeenCalledTimes(1)
    const [url, init] = fetch.mock.calls[0]
    expect(url).toBe('https://proxy.test/v1/chat/completions')
    const headers = (init as RequestInit).headers as Record<string, string>
    expect(headers.Authorization).toBe('Bearer sk-abc')
    expect(headers['Content-Type']).toBe('application/json')
  })

  it('allows a keyless custom endpoint and omits the Authorization header', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(
      jsonResponse(200, { choices: [{ message: { content: 'hi' } }], usage: {} }),
    )

    // No apiKey, but a custom baseUrl (a self-hosted / local server) — the
    // constructor must not throw, and the request must carry no auth header.
    // Clear the env key so the fallback can't supply one for this case.
    const prev = process.env.OPENAI_API_KEY
    delete process.env.OPENAI_API_KEY
    try {
      const provider = createProvider({ baseUrl: 'https://ollama.local-proxy.test' })
      for await (const _ of provider.chat({
        messages: [{ role: 'user', content: 'hello' }],
        stream: false,
      })) {
        // drain
      }
    } finally {
      if (prev === undefined) delete process.env.OPENAI_API_KEY
      else process.env.OPENAI_API_KEY = prev
    }

    const [, init] = fetch.mock.calls[0]
    const headers = (init as RequestInit).headers as Record<string, string>
    expect(headers.Authorization).toBeUndefined()
    expect(headers['Content-Type']).toBe('application/json')
  })

  it('includes system prompt as a leading {role:system} message', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(
      jsonResponse(200, { choices: [{ message: { content: 'ok' } }], usage: {} }),
    )

    const provider = createProvider({ apiKey: 'k', api: 'chat-completions' })
    for await (const _ of provider.chat({
      messages: [{ role: 'user', content: 'hi' }],
      system: 'You are a teapot.',
      stream: false,
    })) {
      // drain
    }
    const body = JSON.parse((fetch.mock.calls[0][1] as { body: string }).body) as {
      messages: Array<{ role: string; content: string }>
    }
    expect(body.messages[0]).toEqual({ role: 'system', content: 'You are a teapot.' })
    expect(body.messages[1]).toMatchObject({ role: 'user', content: 'hi' })
  })

  it('serializes tool_use/tool_result blocks as tool_calls + role:tool messages', async () => {
    // Regression: these blocks used to flatten to placeholder text
    // (`[tool_result for <id>]`), silently dropping every tool result. A
    // multi-turn agentic loop then fed the model empty placeholders and it
    // looped on the same tool call forever (gpt-5.6-luna went 0/8 on the
    // selection selftest for exactly this reason). They must serialize into the
    // structural shape Chat Completions requires.
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(
      jsonResponse(200, { choices: [{ message: { content: 'done' } }], usage: {} }),
    )

    const provider = createProvider({ apiKey: 'k', api: 'chat-completions' })
    for await (const _ of provider.chat({
      messages: [
        { role: 'user', content: 'pick one' },
        {
          role: 'assistant',
          content: [
            { type: 'text', text: 'let me look' },
            { type: 'tool_use', id: 'call_1', name: 'inspect', input: { slug: 'blog' } },
          ],
        },
        {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'call_1', content: 'blog: a full catalog…' },
          ],
        },
      ],
      stream: false,
    })) {
      // drain
    }
    const body = JSON.parse((fetch.mock.calls[0][1] as { body: string }).body) as {
      messages: Array<Record<string, unknown>>
    }
    // Assistant turn carries the tool call, not placeholder text.
    const assistant = body.messages.find((m) => m.role === 'assistant')!
    expect(assistant.tool_calls).toEqual([
      {
        id: 'call_1',
        type: 'function',
        function: { name: 'inspect', arguments: '{"slug":"blog"}' },
      },
    ])
    // Tool result is its own role:tool message carrying the REAL content.
    const toolMsg = body.messages.find((m) => m.role === 'tool')!
    expect(toolMsg).toEqual({
      role: 'tool',
      tool_call_id: 'call_1',
      content: 'blog: a full catalog…',
    })
    // The old bug: no message anywhere should be the flattened placeholder.
    expect(JSON.stringify(body.messages)).not.toContain('[tool_result')
    expect(JSON.stringify(body.messages)).not.toContain('[tool_use')
  })

  it('sends endUserId as safety_identifier, NOT the deprecated `user`', async () => {
    // OpenAI replaced `user` with `safety_identifier` for abuse attribution.
    // This bond is the only OpenAI-compatible one that must differ — its siblings
    // (deepseek, xai, moonshot, alibaba, zhipu) implement `user`, verified
    // accepted against their live APIs.
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(
      jsonResponse(200, { choices: [{ message: { content: '' } }], usage: {} }),
    )

    const provider = createProvider({ apiKey: 'k', api: 'chat-completions' })
    for await (const _ of provider.chat({
      messages: [{ role: 'user', content: 'x' }],
      stream: false,
      endUserId: 'mol_9f2c1ab4',
    })) {
      // drain
    }
    const body = JSON.parse((fetch.mock.calls[0][1] as { body: string }).body) as Record<
      string,
      unknown
    >
    expect(body.safety_identifier).toBe('mol_9f2c1ab4')
    expect(body.user).toBeUndefined()
  })

  it('omits safety_identifier when no endUserId is supplied', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(
      jsonResponse(200, { choices: [{ message: { content: '' } }], usage: {} }),
    )

    const provider = createProvider({ apiKey: 'k', api: 'chat-completions' })
    for await (const _ of provider.chat({
      messages: [{ role: 'user', content: 'x' }],
      stream: false,
    })) {
      // drain
    }
    const body = JSON.parse((fetch.mock.calls[0][1] as { body: string }).body) as Record<
      string,
      unknown
    >
    expect('safety_identifier' in body).toBe(false)
  })

  it('passes temperature through when provided', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(
      jsonResponse(200, { choices: [{ message: { content: '' } }], usage: {} }),
    )

    const provider = createProvider({ apiKey: 'k', api: 'chat-completions' })
    for await (const _ of provider.chat({
      messages: [{ role: 'user', content: 'x' }],
      temperature: 0.42,
      stream: false,
    })) {
      // drain
    }
    const body = JSON.parse((fetch.mock.calls[0][1] as { body: string }).body) as {
      temperature?: number
    }
    expect(body.temperature).toBe(0.42)
  })

  it('uses custom model + maxTokens when supplied', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(
      jsonResponse(200, { choices: [{ message: { content: '' } }], usage: {} }),
    )

    const provider = createProvider({ apiKey: 'k', api: 'chat-completions' })
    for await (const _ of provider.chat({
      messages: [{ role: 'user', content: 'x' }],
      model: 'gpt-4-turbo',
      maxTokens: 2048,
      stream: false,
    })) {
      // drain
    }
    const body = JSON.parse((fetch.mock.calls[0][1] as { body: string }).body) as {
      model: string
      max_completion_tokens: number
      max_tokens?: number
    }
    expect(body.model).toBe('gpt-4-turbo')
    // `max_completion_tokens`, not `max_tokens`: GPT-5-family models 400 on the
    // latter, and it is the only param name accepted by BOTH generations.
    expect(body.max_completion_tokens).toBe(2048)
    expect(body.max_tokens).toBeUndefined()
  })

  it('merges extraBody as a base but never lets it override structural fields', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(
      jsonResponse(200, { choices: [{ message: { content: '' } }], usage: {} }),
    )

    const provider = createProvider({ apiKey: 'k', api: 'chat-completions' })
    for await (const _ of provider.chat({
      messages: [{ role: 'user', content: 'x' }],
      model: 'qwen3.8',
      maxTokens: 128,
      stream: false,
      extraBody: {
        reasoning_effort: 'high',
        enable_thinking: true,
        // A structural key here must NOT win — the bond always sets these.
        model: 'HACKED',
        messages: [],
      },
    })) {
      // drain
    }
    const body = JSON.parse((fetch.mock.calls[0][1] as { body: string }).body) as Record<
      string,
      unknown
    >
    // BYO tunables pass through untouched.
    expect(body.reasoning_effort).toBe('high')
    expect(body.enable_thinking).toBe(true)
    // Structural fields are set by the bond AFTER the spread, so they win.
    expect(body.model).toBe('qwen3.8')
    expect(Array.isArray(body.messages)).toBe(true)
    expect((body.messages as unknown[]).length).toBeGreaterThan(0)
    expect(body.max_completion_tokens).toBe(128)
  })

  it('formats tools into the OpenAI {type: function} shape', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(
      jsonResponse(200, { choices: [{ message: { content: '' } }], usage: {} }),
    )

    const provider = createProvider({ apiKey: 'k', api: 'chat-completions' })
    for await (const _ of provider.chat({
      messages: [{ role: 'user', content: 'x' }],
      tools: [
        {
          name: 'add',
          description: 'Sum two ints',
          parameters: { type: 'object' },
          execute: async () => ({}), // stub: fetch is mocked, never invoked
        },
      ],
      stream: false,
    })) {
      // drain
    }
    const body = JSON.parse((fetch.mock.calls[0][1] as { body: string }).body) as {
      tools: Array<{ type: string; function: { name: string } }>
    }
    expect(body.tools[0].type).toBe('function')
    expect(body.tools[0].function.name).toBe('add')
  })

  const toolChoiceBody = async (
    toolChoice?: 'auto' | 'required' | { type: 'tool'; name: string },
  ) => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(
      jsonResponse(200, { choices: [{ message: { content: '' } }], usage: {} }),
    )
    const provider = createProvider({ apiKey: 'k', api: 'chat-completions' })
    for await (const _ of provider.chat({
      messages: [{ role: 'user', content: 'x' }],
      tools: [
        {
          name: 'finalize',
          description: 'f',
          parameters: { type: 'object' },
          execute: async () => ({}), // stub: fetch is mocked, never invoked
        },
      ],
      toolChoice,
      stream: false,
    })) {
      // drain
    }
    return JSON.parse((fetch.mock.calls[0][1] as { body: string }).body) as {
      tool_choice?: unknown
    }
  }

  it("maps toolChoice 'required' to 'required'", async () => {
    expect((await toolChoiceBody('required')).tool_choice).toBe('required')
  })

  it("maps a { type: 'tool', name } toolChoice to a forced OpenAI function choice", async () => {
    expect((await toolChoiceBody({ type: 'tool', name: 'finalize' })).tool_choice).toEqual({
      type: 'function',
      function: { name: 'finalize' },
    })
  })

  it('omits tool_choice when none is given', async () => {
    expect((await toolChoiceBody()).tool_choice).toBeUndefined()
  })
})

describe('chat() — non-streaming response parsing', () => {
  it('yields text + done events from a {choices: [{message: {content}}]} response', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(
      jsonResponse(200, {
        choices: [{ message: { content: 'Hello!' } }],
        usage: { prompt_tokens: 5, completion_tokens: 2 },
      }),
    )

    const provider = createProvider({ apiKey: 'k', api: 'chat-completions' })
    const events: unknown[] = []
    for await (const e of provider.chat({
      messages: [{ role: 'user', content: 'x' }],
      stream: false,
    })) {
      events.push(e)
    }
    expect(events).toEqual([
      { type: 'text', content: 'Hello!' },
      {
        type: 'done',
        usage: { inputTokens: 5, outputTokens: 2, cacheReadInputTokens: 0 },
        provider: expect.objectContaining({
          endpoint: 'https://api.openai.com/v1/chat/completions',
          model: 'gpt-6-luna',
          requestId: expect.any(String),
        }),
      },
    ])
  })

  it('reports cached prompt tokens (uncached input + cacheRead) from prompt_tokens_details', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(
      jsonResponse(200, {
        choices: [{ message: { content: 'Hi' } }],
        usage: {
          prompt_tokens: 10,
          completion_tokens: 2,
          prompt_tokens_details: { cached_tokens: 8 },
        },
      }),
    )

    const provider = createProvider({ apiKey: 'k', api: 'chat-completions' })
    const events: unknown[] = []
    for await (const e of provider.chat({
      messages: [{ role: 'user', content: 'x' }],
      stream: false,
    })) {
      events.push(e)
    }
    expect(events).toContainEqual({
      type: 'done',
      usage: { inputTokens: 2, outputTokens: 2, cacheReadInputTokens: 8 },
      provider: expect.objectContaining({
        endpoint: 'https://api.openai.com/v1/chat/completions',
        model: 'gpt-6-luna',
        requestId: expect.any(String),
      }),
    })
  })

  it('yields tool_use events for messages with tool_calls', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(
      jsonResponse(200, {
        choices: [
          {
            message: {
              tool_calls: [
                {
                  id: 'call_abc',
                  function: { name: 'add', arguments: '{"a":1,"b":2}' },
                },
              ],
            },
          },
        ],
        usage: {},
      }),
    )

    const provider = createProvider({ apiKey: 'k', api: 'chat-completions' })
    const events: unknown[] = []
    for await (const e of provider.chat({
      messages: [{ role: 'user', content: 'x' }],
      stream: false,
    })) {
      events.push(e)
    }
    expect(events.find((e) => (e as { type: string }).type === 'tool_use')).toEqual({
      type: 'tool_use',
      id: 'call_abc',
      name: 'add',
      input: { a: 1, b: 2 },
    })
  })

  it('falls back to empty input when tool_call arguments are malformed JSON', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(
      jsonResponse(200, {
        choices: [
          {
            message: {
              tool_calls: [{ id: 'c1', function: { name: 'x', arguments: 'not-json' } }],
            },
          },
        ],
        usage: {},
      }),
    )

    const provider = createProvider({ apiKey: 'k', api: 'chat-completions' })
    let toolEvent: { type: string; input: unknown } | undefined
    for await (const e of provider.chat({
      messages: [{ role: 'user', content: 'x' }],
      stream: false,
    })) {
      if ((e as { type: string }).type === 'tool_use') toolEvent = e as typeof toolEvent
    }
    expect(toolEvent?.input).toEqual({})
  })
})

describe('chat() — HTTP error handling', () => {
  function expectError(events: unknown[], messagePattern: RegExp) {
    const err = events.find((e) => (e as { type: string }).type === 'error') as { message: string }
    expect(err).toBeDefined()
    expect(err.message).toMatch(messagePattern)
  }

  it('429 → client message about rate limit (after retries exhausted)', async () => {
    // Retry backoffs are exhausted with fake timers: passing a caller signal
    // that fires during the backoff would now abort the request (the caller's
    // cancellation rethrows) rather than fast-forward the wait.
    vi.useFakeTimers()
    try {
      const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
      fetch.mockResolvedValue(jsonResponse(429, { error: { message: 'too many' } }))

      const provider = createProvider({ apiKey: 'k', api: 'chat-completions' })
      const eventsPromise = (async () => {
        const events: unknown[] = []
        for await (const e of provider.chat({
          messages: [{ role: 'user', content: 'x' }],
          stream: false,
        })) {
          events.push(e)
        }
        return events
      })()
      await vi.runAllTimersAsync()
      const events = await eventsPromise
      expectError(events, /rate limit/i)
    } finally {
      vi.useRealTimers()
    }
  })

  it('401 → "configuration error" message (does NOT leak the actual reason)', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(jsonResponse(401, { error: { message: 'Invalid API key sk-xxx' } }))

    const provider = createProvider({ apiKey: 'k', api: 'chat-completions' })
    const events: unknown[] = []
    for await (const e of provider.chat({
      messages: [{ role: 'user', content: 'x' }],
      stream: false,
    })) {
      events.push(e)
    }
    const err = events.find((e) => (e as { type: string }).type === 'error') as { message: string }
    expect(err.message).toMatch(/configuration error/i)
    // critical: must NOT echo the upstream message that mentions the api key
    expect(err.message).not.toContain('sk-xxx')
  })

  it('400 with context-length error → "Conversation too long" friendly message', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(jsonResponse(400, { error: { message: 'context length exceeded' } }))

    const provider = createProvider({ apiKey: 'k', api: 'chat-completions' })
    const events: unknown[] = []
    for await (const e of provider.chat({
      messages: [{ role: 'user', content: 'x' }],
      stream: false,
    })) {
      events.push(e)
    }
    expectError(events, /conversation too long/i)
  })

  it('503/502 → "temporarily overloaded" message (after retries exhausted)', async () => {
    // Retry backoffs are exhausted with fake timers: passing a caller signal
    // that fires during the backoff would now abort the request (the caller's
    // cancellation rethrows) rather than fast-forward the wait.
    vi.useFakeTimers()
    try {
      const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
      fetch.mockResolvedValue(jsonResponse(503, { error: { message: 'overloaded' } }))

      const provider = createProvider({ apiKey: 'k', api: 'chat-completions' })
      const eventsPromise = (async () => {
        const events: unknown[] = []
        for await (const e of provider.chat({
          messages: [{ role: 'user', content: 'x' }],
          stream: false,
        })) {
          events.push(e)
        }
        return events
      })()
      await vi.runAllTimersAsync()
      const events = await eventsPromise
      expectError(events, /temporarily overloaded/i)
    } finally {
      vi.useRealTimers()
    }
  })

  it('500 → generic "AI service error" message', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(jsonResponse(500, { error: { message: 'boom' } }))

    const provider = createProvider({ apiKey: 'k', api: 'chat-completions' })
    const events: unknown[] = []
    for await (const e of provider.chat({
      messages: [{ role: 'user', content: 'x' }],
      stream: false,
    })) {
      events.push(e)
    }
    expectError(events, /service error/i)
  })

  it('a plain 400 (invalid param, not context-length) → distinct non-retryable message, NOT the generic "try again"', async () => {
    // Regression: every non-context-length 400 used to fall through to the
    // same generic message as a genuinely retryable 5xx.
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(jsonResponse(400, { error: { message: 'temperature must be <= 2' } }))

    const provider = createProvider({ apiKey: 'k', api: 'chat-completions' })
    const events: unknown[] = []
    for await (const e of provider.chat({
      messages: [{ role: 'user', content: 'x' }],
      stream: false,
    })) {
      events.push(e)
    }
    const err = events.find((e) => (e as { type: string }).type === 'error') as { message: string }
    expect(err.message).toBe('AI request was invalid — check the model and request parameters.')
    expect(err.message).not.toBe('AI service error. Please try again.')
  })

  it.each([404, 422])(
    'HTTP %i (retired/unknown model or invalid entity) → distinct non-retryable invalid-request message',
    async (status) => {
      const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
      fetch.mockResolvedValue(jsonResponse(status, { error: { message: 'model not found' } }))

      const provider = createProvider({ apiKey: 'k', api: 'chat-completions' })
      const events: unknown[] = []
      for await (const e of provider.chat({
        messages: [{ role: 'user', content: 'x' }],
        stream: false,
      })) {
        events.push(e)
      }
      const err = events.find((e) => (e as { type: string }).type === 'error') as {
        message: string
      }
      expect(err.message).toBe('AI request was invalid — check the model and request parameters.')
      expect(err.message).not.toBe('AI service error. Please try again.')
    },
  )
})

describe('chat() — Retry-After header parsing', () => {
  it('an HTTP-date Retry-After falls back to exponential backoff instead of a ~0ms retry', async () => {
    vi.useFakeTimers()
    try {
      const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
      let call = 0
      fetch.mockImplementation(() => {
        call += 1
        if (call === 1) {
          return Promise.resolve(
            jsonResponse(
              429,
              { error: { message: 'rate limited' } },
              { 'retry-after': 'Wed, 21 Oct 2026 07:28:00 GMT' },
            ),
          )
        }
        return Promise.resolve(jsonResponse(200, { choices: [{ message: { content: 'ok' } }] }))
      })

      const provider = createProvider({ apiKey: 'k', api: 'chat-completions' })
      const eventsPromise = (async () => {
        const events: unknown[] = []
        for await (const e of provider.chat({
          messages: [{ role: 'user', content: 'x' }],
          stream: false,
        })) {
          events.push(e)
        }
        return events
      })()

      // A NaN-degraded delay (pre-fix) would have already retried well
      // before 500ms; the fixed exponential backoff (attempt 0 = 1000ms)
      // must not have fired the second fetch yet.
      await vi.advanceTimersByTimeAsync(500)
      expect(fetch).toHaveBeenCalledTimes(1)

      await vi.advanceTimersByTimeAsync(2_000)
      await eventsPromise
      expect(fetch).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('chat() — rejected 429/503 bodies are read once and their reason reported', () => {
  it('reports the upstream reason on an ordinary 429 that is still retried', async () => {
    vi.useFakeTimers()
    try {
      const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
      fetch.mockImplementation(() =>
        Promise.resolve(
          jsonResponse(429, {
            error: { type: 'rate_limit_error', message: 'max RPM reached' },
          }),
        ),
      )
      const rateLimits: unknown[] = []
      const provider = createProvider({
        apiKey: 'k',
        api: 'chat-completions',
        onRateLimit: (event) => rateLimits.push(event),
      })
      const eventsPromise = (async () => {
        const events: unknown[] = []
        for await (const e of provider.chat({
          messages: [{ role: 'user', content: 'x' }],
          stream: false,
        })) {
          events.push(e)
        }
        return events
      })()
      await vi.runAllTimersAsync()
      const events = await eventsPromise
      // 1 initial + 3 retries: an ordinary rate limit keeps its budget.
      expect(fetch).toHaveBeenCalledTimes(4)
      expect(rateLimits[0]).toMatchObject({
        status: 429,
        willRetry: true,
        upstreamError: { type: 'rate_limit_error', message: 'max RPM reached' },
      })
      const err = events.find((e) => (e as { type: string }).type === 'error') as {
        message: string
      }
      expect(err.message).toMatch(/rate limit/i)
    } finally {
      vi.useRealTimers()
    }
  })

  it('reads each rejected 429 body exactly once — a final 429 still yields the error event, not a "body already used" throw', async () => {
    vi.useFakeTimers()
    try {
      const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
      // One single-use body per attempt: the FIRST text() consumes it, any
      // later text() on the same object rejects — the shape a real undici
      // body has. Each attempt's read is recorded so the test can prove the
      // loop consumed every rejected body (an unread one pins its connection)
      // and that the error path never asked for it a second time.
      const texts: Array<ReturnType<typeof vi.fn>> = []
      fetch.mockImplementation(() => {
        const response = jsonResponse(429, { error: { message: 'slow down' } })
        const first = response.text.bind(response)
        let used = false
        const text = vi.fn((): Promise<string> => {
          if (used) return Promise.reject(new TypeError('Body is unusable'))
          used = true
          return first()
        })
        texts.push(text)
        return Promise.resolve(
          Object.assign(response, { text }) as Response & { text: () => Promise<string> },
        )
      })
      const provider = createProvider({ apiKey: 'k', api: 'chat-completions' })
      const eventsPromise = (async () => {
        const events: unknown[] = []
        for await (const e of provider.chat({
          messages: [{ role: 'user', content: 'x' }],
          stream: false,
        })) {
          events.push(e)
        }
        return events
      })()
      await vi.runAllTimersAsync()
      const events = await eventsPromise
      expect(fetch).toHaveBeenCalledTimes(4)
      // Every rejected response's body was read exactly once — consumed by the
      // retry loop, never re-read by the error path, never left unread.
      expect(texts).toHaveLength(4)
      for (const text of texts) expect(text).toHaveBeenCalledTimes(1)
      const err = events.find((e) => (e as { type: string }).type === 'error') as {
        message: string
      }
      expect(err.message).toMatch(/rate limit/i)
    } finally {
      vi.useRealTimers()
    }
  })

  it('retries insufficient_quota as throttling on an OpenAI-compatible endpoint', async () => {
    vi.useFakeTimers()
    try {
      const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
      fetch
        .mockResolvedValueOnce(
          jsonResponse(429, {
            error: { code: 'insufficient_quota', message: 'TPS/TPM throttling.' },
          }),
        )
        .mockResolvedValueOnce(jsonResponse(200, { choices: [{ message: { content: 'ok' } }] }))
      const rateLimits: unknown[] = []
      const provider = createProvider({
        apiKey: 'k',
        baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode',
        onRateLimit: (event) => rateLimits.push(event),
      })
      const eventsPromise = (async () => {
        const events: unknown[] = []
        for await (const e of provider.chat({
          messages: [{ role: 'user', content: 'x' }],
          stream: false,
        })) {
          events.push(e)
        }
        return events
      })()
      await vi.runAllTimersAsync()
      const events = await eventsPromise

      expect(fetch).toHaveBeenCalledTimes(2)
      expect(fetch.mock.calls[0][0]).toBe(
        'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions',
      )
      expect(rateLimits[0]).toMatchObject({ status: 429, willRetry: true })
      expect(events).not.toContainEqual(expect.objectContaining({ type: 'error' }))
    } finally {
      vi.useRealTimers()
    }
  })

  it('fails an exhausted quota at once under the default budget and reports why', async () => {
    vi.useFakeTimers()
    try {
      const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
      fetch.mockImplementation(() =>
        Promise.resolve(
          jsonResponse(429, {
            error: {
              type: 'insufficient_quota',
              code: 'insufficient_quota',
              message:
                'You exceeded your current quota, please check your plan and billing details.',
            },
          }),
        ),
      )
      const rateLimits: unknown[] = []
      const provider = createProvider({
        apiKey: 'k',
        api: 'chat-completions',
        onRateLimit: (event) => rateLimits.push(event),
      })
      const eventsPromise = (async () => {
        const events: unknown[] = []
        for await (const e of provider.chat({
          messages: [{ role: 'user', content: 'x' }],
          stream: false,
        })) {
          events.push(e)
        }
        return events
      })()
      await vi.runAllTimersAsync()
      const events = await eventsPromise
      // ONE POST: a quota that cannot recover by waiting never spends the budget.
      expect(fetch).toHaveBeenCalledTimes(1)
      expect(rateLimits).toEqual([
        expect.objectContaining({
          status: 429,
          willRetry: false,
          upstreamError: {
            type: 'insufficient_quota',
            message: expect.stringMatching(/current quota/),
          },
        }),
      ])
      const err = events.find((e) => (e as { type: string }).type === 'error') as {
        message: string
      }
      expect(err.message).toBe('AI service is unavailable right now. Please try again later.')
    } finally {
      vi.useRealTimers()
    }
  })

  it.each([
    'credit_balance_exhausted',
    'organization_spend_limit_exceeded',
    'project_spend_limit_exceeded',
    'organization_usage_limit_exceeded',
  ])('fails the documented 429 quota code %s at once and reports it', async (code) => {
    // OpenAI's error reference says to inspect error.code for these billing,
    // spend, and quota failures; retrying cannot restore API access.
    vi.useFakeTimers()
    try {
      const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
      fetch.mockImplementation(() =>
        Promise.resolve(
          jsonResponse(429, {
            error: { code, message: 'Update the account credits or limits before retrying.' },
          }),
        ),
      )
      const rateLimits: unknown[] = []
      const provider = createProvider({
        apiKey: 'k',
        api: 'chat-completions',
        onRateLimit: (event) => rateLimits.push(event),
      })
      const eventsPromise = (async () => {
        const events: unknown[] = []
        for await (const e of provider.chat({
          messages: [{ role: 'user', content: 'x' }],
          stream: false,
        })) {
          events.push(e)
        }
        return events
      })()
      await vi.runAllTimersAsync()
      const events = await eventsPromise
      expect(fetch).toHaveBeenCalledTimes(1)
      expect(rateLimits).toEqual([
        expect.objectContaining({
          status: 429,
          willRetry: false,
          upstreamError: { type: code, message: expect.any(String) },
        }),
      ])
      const err = events.find((e) => (e as { type: string }).type === 'error') as {
        message: string
      }
      expect(err.message).toBe('AI service is unavailable right now. Please try again later.')
    } finally {
      vi.useRealTimers()
    }
  })

  it.each(
    DOCUMENTED_QUOTA_CODES.flatMap((code) =>
      ([true, false] as const).map((stream) => ({ code, stream })),
    ),
  )(
    'stops a proxy-forwarded $code after one POST when stream=$stream and OpenAI quota semantics are configured',
    async ({ code, stream }) => {
      vi.useFakeTimers()
      try {
        const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
        fetch.mockImplementation(() =>
          Promise.resolve(
            jsonResponse(429, { error: { code, message: 'Forwarded OpenAI quota failure.' } }),
          ),
        )
        const rateLimits: unknown[] = []
        const provider = createProvider({
          apiKey: 'k',
          baseUrl: 'https://proxy.test/openai',
          quotaSemantics: 'openai',
          onRateLimit: (event) => rateLimits.push(event),
        })
        const eventsPromise = (async () => {
          const events: unknown[] = []
          for await (const event of provider.chat({
            messages: [{ role: 'user', content: 'x' }],
            stream,
          })) {
            events.push(event)
          }
          return events
        })()
        await vi.runAllTimersAsync()
        const events = await eventsPromise

        expect(fetch).toHaveBeenCalledTimes(1)
        expect(rateLimits).toEqual([expect.objectContaining({ status: 429, willRetry: false })])
        expect(events).toContainEqual(
          expect.objectContaining({
            type: 'error',
            message: 'AI service is unavailable right now. Please try again later.',
          }),
        )
      } finally {
        vi.useRealTimers()
      }
    },
  )

  it.each([
    { name: 'Azure OpenAI', baseUrl: 'https://resource.openai.azure.com/openai' },
    { name: 'OpenAI on a non-default port', baseUrl: 'https://api.openai.com:8443/' },
  ])('uses OpenAI quota semantics by default for $name', async ({ baseUrl }) => {
    vi.useFakeTimers()
    try {
      const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
      fetch.mockImplementation(() =>
        Promise.resolve(
          jsonResponse(429, {
            error: { code: 'insufficient_quota', message: 'Account quota exhausted.' },
          }),
        ),
      )
      const provider = createProvider({ apiKey: 'k', baseUrl, api: 'chat-completions' })
      const eventsPromise = (async () => {
        const events: unknown[] = []
        for await (const event of provider.chat({
          messages: [{ role: 'user', content: 'x' }],
          stream: false,
        })) {
          events.push(event)
        }
        return events
      })()
      await vi.runAllTimersAsync()
      await eventsPromise

      expect(fetch).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not apply a 429-only quota classification to a 503 response', async () => {
    vi.useFakeTimers()
    try {
      const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
      fetch
        .mockResolvedValueOnce(
          jsonResponse(503, {
            error: { code: 'insufficient_quota', message: 'Unexpected proxy body.' },
          }),
        )
        .mockResolvedValueOnce(jsonResponse(200, { choices: [{ message: { content: 'ok' } }] }))
      const rateLimits: unknown[] = []
      const provider = createProvider({
        apiKey: 'k',
        api: 'chat-completions',
        onRateLimit: (event) => rateLimits.push(event),
      })
      const eventsPromise = (async () => {
        const events: unknown[] = []
        for await (const e of provider.chat({
          messages: [{ role: 'user', content: 'x' }],
          stream: false,
        })) {
          events.push(e)
        }
        return events
      })()
      await vi.runAllTimersAsync()
      const events = await eventsPromise
      expect(fetch).toHaveBeenCalledTimes(2)
      expect(rateLimits[0]).toMatchObject({ status: 503, willRetry: true })
      expect(events).not.toContainEqual(expect.objectContaining({ type: 'error' }))
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('chat() — streaming response parsing', () => {
  it('yields text events from data: lines and a final done event', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(
      sseResponse([
        'data: {"choices":[{"delta":{"content":"Hello"}}]}',
        'data: {"choices":[{"delta":{"content":" world"}}]}',
        'data: {"usage":{"prompt_tokens":10,"completion_tokens":2}}',
        'data: [DONE]',
      ]),
    )

    const provider = createProvider({ apiKey: 'k', api: 'chat-completions' })
    const events: unknown[] = []
    for await (const e of provider.chat({ messages: [{ role: 'user', content: 'x' }] })) {
      events.push(e)
    }
    const texts = events.filter((e) => (e as { type: string }).type === 'text')
    expect(texts).toEqual([
      { type: 'text', content: 'Hello' },
      { type: 'text', content: ' world' },
    ])
    const done = events.find((e) => (e as { type: string }).type === 'done') as {
      usage: { inputTokens: number; outputTokens: number; cacheReadInputTokens?: number }
    }
    expect(done.usage).toEqual({ inputTokens: 10, outputTokens: 2, cacheReadInputTokens: 0 })
  })

  it('skips lines that are not valid SSE data:', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(
      sseResponse([
        ': comment line',
        '',
        'event: ping',
        'data: {"choices":[{"delta":{"content":"hi"}}]}',
        'data: [DONE]',
      ]),
    )
    const provider = createProvider({ apiKey: 'k', api: 'chat-completions' })
    const events: unknown[] = []
    for await (const e of provider.chat({ messages: [{ role: 'user', content: 'x' }] })) {
      events.push(e)
    }
    const texts = events.filter((e) => (e as { type: string }).type === 'text')
    expect(texts).toEqual([{ type: 'text', content: 'hi' }])
  })

  it('silently ignores malformed JSON in data: lines', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(
      sseResponse([
        'data: {malformed',
        'data: {"choices":[{"delta":{"content":"ok"}}]}',
        'data: [DONE]',
      ]),
    )
    const provider = createProvider({ apiKey: 'k', api: 'chat-completions' })
    const events: unknown[] = []
    for await (const e of provider.chat({ messages: [{ role: 'user', content: 'x' }] })) {
      events.push(e)
    }
    const texts = events.filter((e) => (e as { type: string }).type === 'text')
    expect(texts).toEqual([{ type: 'text', content: 'ok' }])
  })

  it('aggregates multi-chunk tool_call arguments before emitting tool_use', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(
      sseResponse([
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c1","function":{"name":"add","arguments":"{\\"a\\":"}}]}}]}',
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"1,\\"b\\":2}"}}]}}]}',
        'data: [DONE]',
      ]),
    )
    const provider = createProvider({ apiKey: 'k', api: 'chat-completions' })
    const events: unknown[] = []
    for await (const e of provider.chat({ messages: [{ role: 'user', content: 'x' }] })) {
      events.push(e)
    }
    const toolUse = events.find((e) => (e as { type: string }).type === 'tool_use') as {
      id: string
      name: string
      input: unknown
    }
    expect(toolUse.id).toBe('c1')
    expect(toolUse.name).toBe('add')
    expect(toolUse.input).toEqual({ a: 1, b: 2 })
  })

  it('surfaces a MID-STREAM error chunk as an `error` event (not a silent drop + misleading `done`)', async () => {
    // OpenAI-compatible APIs can emit `data: {"error": {...}}` mid-stream (a
    // rate-limit/overload during high load). The chunk has no `choices`, so
    // without explicit handling it was silently dropped and the stream fell
    // through to a misleading `done` — the truncated turn read as a success.
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(
      sseResponse([
        'data: {"choices":[{"delta":{"content":"partial"}}]}',
        'data: {"error":{"message":"Rate limit reached","type":"rate_limit_error","code":"rate_limit_exceeded"}}',
      ]),
    )
    const provider = createProvider({ apiKey: 'k', api: 'chat-completions' })
    const events: Array<{ type: string; message?: string; errorKey?: string }> = []
    for await (const e of provider.chat({ messages: [{ role: 'user', content: 'x' }] })) {
      events.push(e as { type: string; message?: string; errorKey?: string })
    }

    // The partial text before the error still streamed…
    expect(events.find((e) => e.type === 'text')).toBeDefined()
    // …then a real error event with the rate-limit message.
    const errorEvent = events.find((e) => e.type === 'error')
    expect(errorEvent).toBeDefined()
    expect(errorEvent!.message).toBe('AI rate limit exceeded. Please try again shortly.')
    expect(errorEvent!.errorKey).toBe('ai.error.apiError')
    // Critically: NO misleading `done` after the error.
    expect(events.some((e) => e.type === 'done')).toBe(false)
    expect(events[events.length - 1].type).toBe('error')
  })
})

describe('secret registration', () => {
  it('registers OPENAI_API_KEY in the @molecule/api-secrets registry', async () => {
    await import('../index.js')
    const { getSecretDefinition } = await import('@molecule/api-secrets')
    expect(getSecretDefinition('OPENAI_API_KEY')).toBeDefined()
  })
})

describe('chat() — mixed tool-result + image message (chat-completions path)', () => {
  it('emits non-tool parts (a screenshot riding a tool result) instead of dropping them', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(
      jsonResponse(200, { choices: [{ message: { content: 'ok' } }], usage: {} }),
    )
    const provider = createProvider({ apiKey: 'sk-abc', baseUrl: 'https://proxy.test' })
    for await (const _ of provider.chat({
      stream: false,
      messages: [
        { role: 'user', content: 'shoot the page' },
        {
          role: 'assistant',
          content: [
            { type: 'text', text: 'taking the screenshot' },
            { type: 'tool_use', id: 'tc1', name: 'screenshot_preview', input: { path: '/' } },
          ],
        },
        {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'tc1', content: 'Screenshot saved.' },
            { type: 'image', mediaType: 'image/jpeg', data: 'QUJD' },
          ],
        },
      ],
    })) {
      // drain
    }
    const body = JSON.parse((fetch.mock.calls[0][1] as RequestInit).body as string)
    const toolMsg = body.messages.find(
      (m: { role: string; tool_call_id?: string }) => m.role === 'tool' && m.tool_call_id === 'tc1',
    )
    expect(toolMsg).toBeDefined()
    const imageMsg = body.messages.find(
      (m: { content?: Array<{ type?: string }> }) =>
        Array.isArray(m.content) && m.content.some((p) => p?.type === 'image_url'),
    )
    expect(imageMsg).toBeDefined()
    expect(imageMsg.role).toBe('user')
    expect(imageMsg.content[0].image_url.url).toBe('data:image/jpeg;base64,QUJD')
    expect(body.messages.indexOf(imageMsg)).toBeGreaterThan(body.messages.indexOf(toolMsg))
  })
})

// ---------------------------------------------------------------------------
// Transport hardening — every failure phase answers with the sanitized error
// event; only the CALLER's own abort propagates (the Anthropic contract).
// ---------------------------------------------------------------------------

describe('chat() — transport hardening', () => {
  /**
   * Collects all events from a chat() call, resolving even when the generator
   * throws (the rejection itself is then the assertion).
   */
  async function collectAll(
    provider: AIProvider,
    params: Record<string, unknown>,
  ): Promise<Array<{ type: string; message?: string; errorKey?: string }>> {
    const events: Array<{ type: string; message?: string; errorKey?: string }> = []
    for await (const e of provider.chat({
      messages: [{ role: 'user', content: 'x' }],
      ...params,
    })) {
      events.push(e as { type: string; message?: string; errorKey?: string })
    }
    return events
  }

  /** A mock Response whose body dies on the first read. */
  const deadStreamReader = (): Record<string, unknown> => ({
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

  beforeEach(() => {
    vi.clearAllMocks()
  })

  // -- Pre-response transport failure (item: fetch that throws before headers) --

  it('yields the sanitized error event when the request fails before any response arrives', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    // A transport failure BEFORE the headers — DNS, TLS, ECONNREFUSED, a proxy
    // cut — rejects `fetch` itself. Every other failure of chat() answers with
    // this sanitized event; the raw `TypeError: fetch failed` must not escape
    // the generator carrying no errorKey.
    fetch.mockRejectedValue(new TypeError('fetch failed'))

    const provider = createProvider({ apiKey: 'k', api: 'chat-completions' })
    const events = await collectAll(provider, {})

    expect(events).toHaveLength(1)
    expect(events[0]).toEqual({
      type: 'error',
      message: 'AI service error. Please try again.',
      errorKey: 'ai.error.apiError',
    })
    // One attempt: a request that never reached the API is not a retryable
    // rate-limit answer, and the retry loop never sees its status.
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('types the provider DEFAULT timeout firing before the response as the sanitized error event', async () => {
    // The bond-owned 5-minute AbortSignal.timeout (no caller signal passed)
    // firing while awaiting the response headers is a deadline, not a caller
    // cancellation — it must answer with the error event, never a raw
    // TimeoutError.
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockRejectedValue(
      new DOMException('The operation was aborted due to timeout', 'TimeoutError'),
    )

    const provider = createProvider({ apiKey: 'k', api: 'chat-completions' })
    const events = await collectAll(provider, {})

    expect(events.find((e) => e.type === 'error')).toMatchObject({
      type: 'error',
      errorKey: 'ai.error.apiError',
    })
  })

  it('yields the sanitized error event when the Responses request fails before any response arrives', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockRejectedValue(new TypeError('fetch failed'))

    const provider = createProvider({ apiKey: 'k', api: 'responses' })
    const events = await collectAll(provider, {})

    expect(events).toEqual([
      {
        type: 'error',
        message: 'AI service error. Please try again.',
        errorKey: 'ai.error.apiError',
      },
    ])
  })

  it('rethrows when the CALLER aborted before any response arrived', async () => {
    // The caller's own abort stays the caller's to handle in this phase too,
    // exactly as it is mid-stream: the bond never converts it into an API-error
    // event on their behalf.
    const controller = new AbortController()
    controller.abort()
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockRejectedValue(new DOMException('This operation was aborted', 'AbortError'))

    const provider = createProvider({ apiKey: 'k', api: 'chat-completions' })
    await expect(collectAll(provider, { signal: controller.signal })).rejects.toThrow(/aborted/)
  })

  // -- Mid-stream body death --

  it('CANCELS the response body when a mid-stream error event stops the stream early', async () => {
    // The generator returns at the error event while the body still has unread
    // stream behind it. A live-but-unread body holds its connection out of the
    // pool until GC reclaims it — the unread remainder must be released.
    const cancel = vi.fn().mockResolvedValue(undefined)
    const releaseLock = vi.fn()
    const text =
      'data: ' +
      JSON.stringify({ choices: [{ delta: { content: 'partial' } }] }) +
      '\n' +
      'data: ' +
      JSON.stringify({
        error: { message: 'Rate limit reached', type: 'rate_limit_error' },
      }) +
      '\n'
    let sent = false
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue({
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

    const provider = createProvider({ apiKey: 'k', api: 'chat-completions' })
    const events = await collectAll(provider, {})

    expect(events.find((e) => e.type === 'error')).toBeDefined()
    // The unread remainder of the body was released, then the lock dropped.
    expect(cancel).toHaveBeenCalledTimes(1)
    expect(releaseLock).toHaveBeenCalledTimes(1)
    expect(events.some((e) => e.type === 'done')).toBe(false)
  })

  it('a body that dies MID-STREAM yields the error event instead of a raw TypeError escaping the generator', async () => {
    // A connection reset / proxy cut after the 200 OK rejects reader.read().
    // Every other failure of chat() answers with the sanitized error event;
    // the mid-stream body death must not throw raw out of chat() — no errorKey,
    // an internal "terminated" message, and caller logic keyed on error events
    // never firing.
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(deadStreamReader())

    const provider = createProvider({ apiKey: 'k', api: 'chat-completions' })
    const events = await collectAll(provider, {})

    expect(events.find((e) => e.type === 'error')).toMatchObject({
      type: 'error',
      message: 'AI service error. Please try again.',
      errorKey: 'ai.error.apiError',
    })
    // No misleading done after the failure.
    expect(events.some((e) => e.type === 'done')).toBe(false)
  })

  it('the provider default timeout firing mid-stream yields the error event (the caller never aborted)', async () => {
    // Same shape as the network death, driven by the bond's OWN 5-minute
    // timeout (no caller signal passed): the raw TimeoutError must not escape.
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

    const provider = createProvider({ apiKey: 'k', api: 'chat-completions' })
    const events = await collectAll(provider, {})

    expect(events.find((e) => e.type === 'error')).toMatchObject({
      type: 'error',
      errorKey: 'ai.error.apiError',
    })
  })

  it('the Responses stream yields the sanitized error event when its body dies mid-stream', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(deadStreamReader())

    const provider = createProvider({ apiKey: 'k', api: 'responses' })
    const events = await collectAll(provider, {})

    expect(events.find((e) => e.type === 'error')).toMatchObject({
      type: 'error',
      message: 'AI service error. Please try again.',
      errorKey: 'ai.error.apiError',
    })
    expect(events.some((e) => e.type === 'done')).toBe(false)
  })

  it('rethrows when the CALLER signal aborted mid-stream (the caller owns that abort)', async () => {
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

    const provider = createProvider({ apiKey: 'k', api: 'chat-completions' })
    await expect(collectAll(provider, { signal: controller.signal })).rejects.toThrow()
  })

  // -- Terminal reads --

  it('a 2xx body that is not JSON (stream:false) yields an error event, not a thrown SyntaxError', async () => {
    // The non-streaming path parsed the success body with a bare json(): a
    // proxy/WAF interstitial on a 200 must yield the error event like every
    // other failure, not throw a raw SyntaxError out of the generator.
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(new Response('<html>proxy interstitial</html>', { status: 200 }))

    const provider = createProvider({ apiKey: 'k', api: 'chat-completions' })
    const events = await collectAll(provider, { stream: false })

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
    // detail may only downgrade the message.
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue({
      ok: false,
      status: 500,
      statusText: 'Status 500',
      text: vi.fn().mockRejectedValue(new TypeError('terminated')),
      json: vi.fn().mockRejectedValue(new Error('not json')),
      headers: new Headers(),
      body: null,
    })

    const provider = createProvider({ apiKey: 'k', api: 'chat-completions' })
    const events = await collectAll(provider, { stream: false })

    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ type: 'error', errorKey: 'ai.error.apiError' })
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
      const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
      fetch.mockResolvedValue(response)

      try {
        const provider = createProvider({ apiKey: 'k', api: 'chat-completions' })
        const eventsPromise = collectAll(provider, { stream })
        await readStarted
        deadline.abort(new DOMException('deadline-review-marker', 'TimeoutError'))
        const events = await eventsPromise

        expect(fetch).toHaveBeenCalledTimes(1)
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
    vi.useFakeTimers()
    try {
      const controller = new AbortController()
      const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
      // A REAL Response: its body genuinely reads, so the retry loop consumes
      // it and the abort lands during the sleep, not during the read.
      fetch.mockImplementationOnce(async () => new Response('rate limited', { status: 429 }))
      fetch.mockImplementation(async () => {
        throw new Error('no retry fetch may follow the abort')
      })

      const provider = createProvider({ apiKey: 'k', api: 'chat-completions' })
      const eventsPromise = collectAll(provider, { signal: controller.signal })
      // The assertion is attached BEFORE the abort: the rejection lands during
      // the timer advance below.
      const aborting = expect(eventsPromise).rejects.toThrow(/aborted/i)
      // Let the provider take the 429, read its body and enter the backoff
      // sleep, then abort the way a caller that gave up would.
      await vi.advanceTimersByTimeAsync(0)
      controller.abort()

      // The abort itself, not a rate-limit event and not a raw TypeError.
      await aborting
      // One attempt: the abort ended the retry instead of issuing another fetch.
      expect(fetch).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it("surfaces the caller's OWN abort reason, not a synthesized one", async () => {
    vi.useFakeTimers()
    try {
      const controller = new AbortController()
      const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
      fetch.mockImplementationOnce(async () => new Response('rate limited', { status: 429 }))
      fetch.mockImplementation(async () => {
        throw new Error('no retry fetch may follow the abort')
      })

      const provider = createProvider({ apiKey: 'k', api: 'chat-completions' })
      const eventsPromise = collectAll(provider, { signal: controller.signal })
      const aborting = expect(eventsPromise).rejects.toThrow('the user pressed Stop')
      await vi.advanceTimersByTimeAsync(0)
      controller.abort(new Error('the user pressed Stop'))

      await aborting
    } finally {
      vi.useRealTimers()
    }
  })

  it('drops the backoff abort listener once the backoff timer fires, so a reused caller signal accumulates none', async () => {
    // The backoff sleep must remove its abort listener when the timer wins: a
    // caller that passes one long-lived controller's signal across turns would
    // otherwise accumulate a dead listener per rate-limited retry, all of them
    // firing on the controller's eventual abort.
    vi.useFakeTimers()
    try {
      const controller = new AbortController()
      const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
      fetch
        .mockImplementationOnce(async () => new Response('rate limited', { status: 429 }))
        .mockResolvedValueOnce(
          jsonResponse(200, { choices: [{ message: { content: 'ok' } }], usage: {} }),
        )

      const provider = createProvider({ apiKey: 'k', api: 'chat-completions' })
      const eventsPromise = collectAll(provider, { signal: controller.signal })
      // Run out the whole backoff (the timer path, not the abort path) and let
      // the retried request finish.
      await vi.advanceTimersByTimeAsync(60_000)
      await eventsPromise

      expect(fetch).toHaveBeenCalledTimes(2)
      expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not arm the backoff timer when the caller aborted before the sleep began', async () => {
    // A signal that aborted BEFORE the sleep registers its listener never fires
    // another `abort` event, so the sleep must check `signal.aborted` up front
    // instead of sitting out the whole backoff waiting for an event that
    // cannot come.
    vi.useFakeTimers()
    try {
      const controller = new AbortController()
      const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
      fetch.mockImplementationOnce(async () => {
        const response = new Response('rate limited', { status: 429 })
        const text = response.text.bind(response)
        response.text = async () => {
          controller.abort()
          await text()
          return JSON.stringify({ error: { type: 'rate_limit_error' } })
        }
        return response
      })
      fetch.mockImplementation(async () => {
        throw new Error('no retry fetch may follow the abort')
      })

      const provider = createProvider({ apiKey: 'k', api: 'chat-completions' })
      const eventsPromise = collectAll(provider, { signal: controller.signal })
      // Watched before the timer advance, which is when the rejection lands.
      const aborting = expect(eventsPromise).rejects.toThrow(/aborted/i)
      // Let the provider take the 429, read its body (aborting) and reach the
      // sleep — without advancing either fake timer.
      await vi.advanceTimersByTimeAsync(0)
      // Nothing may be counting down for a signal that has already aborted.
      expect(vi.getTimerCount()).toBe(0)

      // The caller's abort, not the discarded 429's rate-limit message.
      await aborting
      expect(fetch).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })

  // -- Tool-call progress (chat-completions path) --

  it('emits tool_use_start then tool_input_delta chunks before the final tool_use', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(
      sseResponse([
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_x","function":{"name":"write_file","arguments":"{\\"path\\":"}}]}}]}',
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"a.ts\\"}"}}]}}]}',
        'data: [DONE]',
      ]),
    )

    const provider = createProvider({ apiKey: 'k', api: 'chat-completions' })
    const events: Array<{ type: string; id?: string; name?: string; chars?: number }> = []
    for await (const e of provider.chat({ messages: [{ role: 'user', content: 'h' }] })) {
      events.push(e as { type: string })
    }

    // Start surfaces immediately with id + name, before the arguments stream.
    expect(events.find((e) => e.type === 'tool_use_start')).toMatchObject({
      type: 'tool_use_start',
      id: 'call_x',
      name: 'write_file',
    })
    // Each argument chunk streams as a tool_input_delta carrying real progress
    // — a char count, not the content. The counts sum to the full input length.
    const deltas = events.filter((e) => e.type === 'tool_input_delta')
    expect(deltas.reduce((sum, d) => sum + (d.chars ?? 0), 0)).toBe('{"path":"a.ts"}'.length)
    // The final tool_use carries the fully-parsed input.
    expect(events.find((e) => e.type === 'tool_use')).toMatchObject({
      type: 'tool_use',
      id: 'call_x',
      name: 'write_file',
      input: { path: 'a.ts' },
    })
    // Ordering: start → deltas → final tool_use.
    const iStart = events.findIndex((e) => e.type === 'tool_use_start')
    const iDelta = events.findIndex((e) => e.type === 'tool_input_delta')
    const iUse = events.findIndex((e) => e.type === 'tool_use')
    expect(iStart).toBeLessThan(iDelta)
    expect(iDelta).toBeLessThan(iUse)
  })

  // -- Reasoning content (chat-completions path) --

  it('emits thinking events from delta.reasoning_content', async () => {
    // This path serves bring-your-own OpenAI-compatible endpoints whose models
    // stream reasoning as `delta.reasoning_content`; dropping it loses the
    // model's reasoning on every such endpoint.
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(
      sseResponse([
        'data: {"choices":[{"delta":{"reasoning_content":"step 1"}}]}',
        'data: {"choices":[{"delta":{"content":"answer"}}]}',
        'data: [DONE]',
      ]),
    )

    const provider = createProvider({ apiKey: 'k', api: 'chat-completions' })
    const events: Array<{ type: string; content?: string }> = []
    for await (const e of provider.chat({ messages: [{ role: 'user', content: 'h' }] })) {
      events.push(e as { type: string; content?: string })
    }
    expect(events.find((e) => e.type === 'thinking')).toEqual({
      type: 'thinking',
      content: 'step 1',
    })
    expect(events.find((e) => e.type === 'text')).toEqual({ type: 'text', content: 'answer' })
  })

  it('emits thinking before text when a non-streamed message carries reasoning_content', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(
      jsonResponse(200, {
        choices: [{ message: { reasoning_content: 'pondering...', content: 'Final answer' } }],
        usage: {},
      }),
    )

    const provider = createProvider({ apiKey: 'k', api: 'chat-completions' })
    const events = await collectAll(provider, { stream: false })
    expect(events.map((e) => e.type)).toEqual(['thinking', 'text', 'done'])
    expect(events[0]).toEqual({ type: 'thinking', content: 'pondering...' })
    expect(events[1]).toEqual({ type: 'text', content: 'Final answer' })
  })

  it('reports provider metadata (actual model, responseId, traceId) on non-streaming done events for chat-completions and responses APIs', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValueOnce(
      jsonResponse(
        200,
        {
          id: 'chatcmpl-oai-1',
          model: 'gpt-6-luna-2026-12-01',
          choices: [{ message: { content: 'Chat answer.' } }],
          usage: { prompt_tokens: 10, completion_tokens: 4 },
        },
        { 'x-request-id': 'req-oai-1' },
      ),
    )
    const chatProvider = createProvider({ apiKey: 'k', api: 'chat-completions' })
    const chatEvents = await collectAll(chatProvider, { stream: false })
    expect(chatEvents.at(-1)).toMatchObject({
      type: 'done',
      provider: {
        model: 'gpt-6-luna-2026-12-01',
        responseId: 'chatcmpl-oai-1',
        traceId: 'req-oai-1',
      },
    })

    fetch.mockResolvedValueOnce(
      jsonResponse(
        200,
        {
          id: 'resp-oai-2',
          model: 'gpt-6-luna-2026-12-01',
          output: [
            { type: 'message', content: [{ type: 'output_text', text: 'Responses answer.' }] },
          ],
          usage: { input_tokens: 12, output_tokens: 5 },
        },
        { 'x-request-id': 'req-oai-2' },
      ),
    )
    const responsesProvider = createProvider({ apiKey: 'k', api: 'responses' })
    const responsesEvents = await collectAll(responsesProvider, { stream: false })
    expect(responsesEvents.at(-1)).toMatchObject({
      type: 'done',
      provider: {
        model: 'gpt-6-luna-2026-12-01',
        responseId: 'resp-oai-2',
        traceId: 'req-oai-2',
      },
    })
  })
})
