import { getEventListeners } from 'node:events'

vi.mock('@molecule/api-i18n', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  t: vi.fn((_key: string, _values?: unknown, options?: { defaultValue?: string }) => {
    return options?.defaultValue ?? _key
  }),
}))

vi.mock('@molecule/api-bond', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getLogger: () => ({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  }),
}))

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { ChatMessage } from '@molecule/api-ai'

import { createProvider } from '../provider.js'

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

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn())
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('createProvider', () => {
  it('returns a provider with name "xai"', () => {
    const provider = createProvider({ apiKey: 'k' })
    expect(provider.name).toBe('xai')
  })

  it('falls back to XAI_API_KEY env var when no config', () => {
    const prev = process.env.XAI_API_KEY
    process.env.XAI_API_KEY = 'env-key'
    try {
      const provider = createProvider()
      expect(provider.name).toBe('xai')
    } finally {
      if (prev === undefined) delete process.env.XAI_API_KEY
      else process.env.XAI_API_KEY = prev
    }
  })

  it('throws naming XAI_API_KEY when no key is configured (config or env)', () => {
    const prev = process.env.XAI_API_KEY
    delete process.env.XAI_API_KEY
    try {
      expect(() => createProvider()).toThrow(/XAI_API_KEY/)
    } finally {
      if (prev === undefined) delete process.env.XAI_API_KEY
      else process.env.XAI_API_KEY = prev
    }
  })
})

describe('chat() — request shape', () => {
  it('POSTs to baseUrl + /v1/chat/completions with Bearer auth', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(
      jsonResponse(200, { choices: [{ message: { content: 'hi' } }], usage: {} }),
    )

    const provider = createProvider({ apiKey: 'grok-key', baseUrl: 'https://grok.test' })
    for await (const _ of provider.chat({
      messages: [{ role: 'user', content: 'hello' }],
      stream: false,
    })) {
      // drain
    }

    expect(fetch).toHaveBeenCalledTimes(1)
    const [url, init] = fetch.mock.calls[0]
    expect(url).toBe('https://grok.test/v1/chat/completions')
    const headers = (init as RequestInit).headers as Record<string, string>
    expect(headers.Authorization).toBe('Bearer grok-key')
    expect(headers['Content-Type']).toBe('application/json')
    expect((init as RequestInit).method).toBe('POST')
  })

  it('defaults baseUrl to https://api.x.ai', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(
      jsonResponse(200, { choices: [{ message: { content: 'hi' } }], usage: {} }),
    )

    const provider = createProvider({ apiKey: 'k' })
    for await (const _ of provider.chat({
      messages: [{ role: 'user', content: 'h' }],
      stream: false,
    })) {
      // drain
    }
    expect(fetch.mock.calls[0][0]).toBe('https://api.x.ai/v1/chat/completions')
  })

  it('honours XAI_BASE_URL env var', async () => {
    const prev = process.env.XAI_BASE_URL
    process.env.XAI_BASE_URL = 'https://gateway.broker'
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
      if (prev === undefined) delete process.env.XAI_BASE_URL
      else process.env.XAI_BASE_URL = prev
    }
  })

  it('config.baseUrl takes precedence over XAI_BASE_URL env var', async () => {
    const prev = process.env.XAI_BASE_URL
    process.env.XAI_BASE_URL = 'https://env.broker'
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
      if (prev === undefined) delete process.env.XAI_BASE_URL
      else process.env.XAI_BASE_URL = prev
    }
  })

  const toolChoiceBody = async (
    toolChoice?: 'auto' | 'required' | { type: 'tool'; name: string },
  ) => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(
      jsonResponse(200, { choices: [{ message: { content: '' } }], usage: {} }),
    )
    const provider = createProvider({ apiKey: 'k' })
    for await (const _ of provider.chat({
      messages: [{ role: 'user', content: 'h' }],
      tools: [
        {
          name: 'finalize',
          description: 'f',
          parameters: { type: 'object' },
          execute: async () => undefined,
        },
      ],
      toolChoice,
      stream: false,
    })) {
      // drain
    }
    return JSON.parse((fetch.mock.calls[0][1] as RequestInit).body as string)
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

  it('includes system prompt as leading {role:system}', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(
      jsonResponse(200, { choices: [{ message: { content: 'ok' } }], usage: {} }),
    )

    const provider = createProvider({ apiKey: 'k' })
    for await (const _ of provider.chat({
      messages: [{ role: 'user', content: 'h' }],
      system: 'you are helpful',
      stream: false,
    })) {
      // drain
    }
    const body = JSON.parse((fetch.mock.calls[0][1] as RequestInit).body as string)
    expect(body.messages[0]).toEqual({ role: 'system', content: 'you are helpful' })
    expect(body.messages[1]).toEqual({ role: 'user', content: 'h' })
  })

  describe('system-role message delivery', () => {
    async function messagesBody(params: {
      messages: ChatMessage[]
      system?: string
    }): Promise<Array<Record<string, unknown>>> {
      const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
      fetch.mockResolvedValue(
        jsonResponse(200, { choices: [{ message: { content: 'ok' } }], usage: {} }),
      )
      const provider = createProvider({ apiKey: 'k' })
      for await (const _ of provider.chat({ ...params, stream: false })) {
        // drain
      }
      return JSON.parse((fetch.mock.calls[0][1] as RequestInit).body as string).messages
    }

    it('delivers a system-role message when no system parameter is given', async () => {
      const messages = await messagesBody({
        messages: [
          { role: 'system', content: 'Answer with one word.' },
          { role: 'user', content: 'hello' },
        ],
      })
      expect(messages).toEqual([
        { role: 'system', content: 'Answer with one word.' },
        { role: 'user', content: 'hello' },
      ])
    })

    it('sends the system parameter first and the system-role message in its place', async () => {
      const messages = await messagesBody({
        system: 'Be brief.',
        messages: [
          { role: 'user', content: 'pick a color' },
          { role: 'system', content: 'Answer only in French.' },
          { role: 'user', content: 'hello' },
        ],
      })
      expect(messages).toEqual([
        { role: 'system', content: 'Be brief.' },
        { role: 'user', content: 'pick a color' },
        { role: 'system', content: 'Answer only in French.' },
        { role: 'user', content: 'hello' },
      ])
    })

    it('delivers a system-role message carrying content blocks (text + unsupported attachment placeholder)', async () => {
      const messages = await messagesBody({
        messages: [
          {
            role: 'system',
            content: [
              { type: 'text', text: 'Rules apply.' },
              { type: 'document', mediaType: 'application/pdf', data: 'x' },
            ],
          },
          { role: 'user', content: 'hello' },
        ],
      })
      expect(messages).toEqual([
        {
          role: 'system',
          content: [
            { type: 'text', text: 'Rules apply.' },
            {
              type: 'text',
              text: '[Document attachment (application/pdf) — not supported by this provider]',
            },
          ],
        },
        { role: 'user', content: 'hello' },
      ])
    })
  })

  it('uses max_completion_tokens (not max_tokens)', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(
      jsonResponse(200, { choices: [{ message: { content: 'ok' } }], usage: {} }),
    )

    const provider = createProvider({ apiKey: 'k' })
    for await (const _ of provider.chat({
      messages: [{ role: 'user', content: 'h' }],
      maxTokens: 1234,
      stream: false,
    })) {
      // drain
    }
    const body = JSON.parse((fetch.mock.calls[0][1] as RequestInit).body as string)
    expect(body.max_completion_tokens).toBe(1234)
    expect(body.max_tokens).toBeUndefined()
  })

  it('defaults model to grok-4.7', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(
      jsonResponse(200, { choices: [{ message: { content: 'ok' } }], usage: {} }),
    )

    const provider = createProvider({ apiKey: 'k' })
    for await (const _ of provider.chat({
      messages: [{ role: 'user', content: 'h' }],
      stream: false,
    })) {
      // drain
    }
    const body = JSON.parse((fetch.mock.calls[0][1] as RequestInit).body as string)
    expect(body.model).toBe('grok-4.7')
  })

  it('passes caller-supplied model verbatim', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(
      jsonResponse(200, { choices: [{ message: { content: 'ok' } }], usage: {} }),
    )

    const provider = createProvider({ apiKey: 'k' })
    for await (const _ of provider.chat({
      messages: [{ role: 'user', content: 'h' }],
      model: 'grok-4-special',
      stream: false,
    })) {
      // drain
    }
    const body = JSON.parse((fetch.mock.calls[0][1] as RequestInit).body as string)
    expect(body.model).toBe('grok-4-special')
  })

  it('adds stream_options.include_usage when streaming', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(sseResponse(['data: [DONE]']))

    const provider = createProvider({ apiKey: 'k' })
    for await (const _ of provider.chat({ messages: [{ role: 'user', content: 'h' }] })) {
      // drain
    }
    const body = JSON.parse((fetch.mock.calls[0][1] as RequestInit).body as string)
    expect(body.stream).toBe(true)
    expect(body.stream_options).toEqual({ include_usage: true })
  })

  it('omits stream_options when not streaming', async () => {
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
    const body = JSON.parse((fetch.mock.calls[0][1] as RequestInit).body as string)
    expect(body.stream).toBe(false)
    expect(body.stream_options).toBeUndefined()
  })

  it('formats tools as {type:function, function:{name, description, parameters}}', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(
      jsonResponse(200, { choices: [{ message: { content: 'ok' } }], usage: {} }),
    )

    const provider = createProvider({ apiKey: 'k' })
    for await (const _ of provider.chat({
      messages: [{ role: 'user', content: 'h' }],
      stream: false,
      tools: [
        {
          name: 'add',
          description: 'sum',
          parameters: { type: 'object' },
          execute: async () => undefined,
        },
      ],
    })) {
      // drain
    }
    const body = JSON.parse((fetch.mock.calls[0][1] as RequestInit).body as string)
    expect(body.tools).toEqual([
      {
        type: 'function',
        function: { name: 'add', description: 'sum', parameters: { type: 'object' } },
      },
    ])
  })

  it('passes temperature when supplied (and no thinking)', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(
      jsonResponse(200, { choices: [{ message: { content: 'h' } }], usage: {} }),
    )

    const provider = createProvider({ apiKey: 'k' })
    for await (const _ of provider.chat({
      messages: [{ role: 'user', content: 'h' }],
      stream: false,
      temperature: 0.42,
    })) {
      // drain
    }
    const body = JSON.parse((fetch.mock.calls[0][1] as RequestInit).body as string)
    expect(body.temperature).toBe(0.42)
    expect(body.reasoning_effort).toBeUndefined()
  })

  describe('thinking → reasoning_effort mapping', () => {
    it('budgetTokens >= 8000 → "high"', async () => {
      const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
      fetch.mockResolvedValue(
        jsonResponse(200, { choices: [{ message: { content: 'h' } }], usage: {} }),
      )

      const provider = createProvider({ apiKey: 'k' })
      for await (const _ of provider.chat({
        messages: [{ role: 'user', content: 'h' }],
        stream: false,
        thinking: { type: 'enabled', budgetTokens: 8000 },
      })) {
        // drain
      }
      const body = JSON.parse((fetch.mock.calls[0][1] as RequestInit).body as string)
      expect(body.reasoning_effort).toBe('high')
    })

    it('budgetTokens < 8000 → "low"', async () => {
      const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
      fetch.mockResolvedValue(
        jsonResponse(200, { choices: [{ message: { content: 'h' } }], usage: {} }),
      )

      const provider = createProvider({ apiKey: 'k' })
      for await (const _ of provider.chat({
        messages: [{ role: 'user', content: 'h' }],
        stream: false,
        thinking: { type: 'enabled', budgetTokens: 1000 },
      })) {
        // drain
      }
      const body = JSON.parse((fetch.mock.calls[0][1] as RequestInit).body as string)
      expect(body.reasoning_effort).toBe('low')
    })

    it('thinking suppresses temperature (mutually exclusive in xAI API)', async () => {
      const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
      fetch.mockResolvedValue(
        jsonResponse(200, { choices: [{ message: { content: 'h' } }], usage: {} }),
      )

      const provider = createProvider({ apiKey: 'k' })
      for await (const _ of provider.chat({
        messages: [{ role: 'user', content: 'h' }],
        stream: false,
        thinking: { type: 'enabled', budgetTokens: 5000 },
        temperature: 0.9,
      })) {
        // drain
      }
      const body = JSON.parse((fetch.mock.calls[0][1] as RequestInit).body as string)
      expect(body.reasoning_effort).toBe('low')
      expect(body.temperature).toBeUndefined()
    })
  })
})

describe('chat() — non-streaming response parsing', () => {
  it('emits text + done with token counts from usage', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(
      jsonResponse(200, {
        choices: [{ message: { content: 'Hello!' } }],
        usage: { prompt_tokens: 5, completion_tokens: 2 },
      }),
    )

    const provider = createProvider({ apiKey: 'k' })
    const events: unknown[] = []
    for await (const e of provider.chat({
      messages: [{ role: 'user', content: 'x' }],
      stream: false,
    })) {
      events.push(e)
    }
    expect(events).toEqual([
      { type: 'text', content: 'Hello!' },
      { type: 'done', usage: { inputTokens: 5, outputTokens: 2, cacheReadInputTokens: 0 } },
    ])
  })

  it('reports cached prompt tokens (uncached input + cacheRead) from prompt_tokens_details', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(
      jsonResponse(200, {
        choices: [{ message: { content: 'Hi' } }],
        // prompt_tokens is the TOTAL (cached + uncached); 8 of 10 were cached.
        usage: {
          prompt_tokens: 10,
          completion_tokens: 2,
          prompt_tokens_details: { cached_tokens: 8 },
        },
      }),
    )

    const provider = createProvider({ apiKey: 'k' })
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
    })
  })

  it('emits thinking before text when reasoning_content present', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(
      jsonResponse(200, {
        choices: [{ message: { reasoning_content: 'pondering...', content: 'Final answer' } }],
        usage: {},
      }),
    )

    const provider = createProvider({ apiKey: 'k' })
    const events: { type: string; content?: string }[] = []
    for await (const e of provider.chat({
      messages: [{ role: 'user', content: 'x' }],
      stream: false,
    })) {
      events.push(e as { type: string; content?: string })
    }
    expect(events.map((e) => e.type)).toEqual(['thinking', 'text', 'done'])
    expect(events[0].content).toBe('pondering...')
    expect(events[1].content).toBe('Final answer')
  })

  it('emits tool_use with parsed JSON arguments', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(
      jsonResponse(200, {
        choices: [
          {
            message: {
              tool_calls: [
                { id: 'call_abc', function: { name: 'add', arguments: '{"a":1,"b":2}' } },
              ],
            },
          },
        ],
        usage: {},
      }),
    )

    const provider = createProvider({ apiKey: 'k' })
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

    const provider = createProvider({ apiKey: 'k' })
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
  function expectError(events: unknown[], pattern: RegExp) {
    const err = events.find((e) => (e as { type: string }).type === 'error') as { message: string }
    expect(err).toBeDefined()
    expect(err.message).toMatch(pattern)
  }

  it('400 invalid_image → attachment-specific client message, not the generic 400 text', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(
      jsonResponse(400, {
        code: 'invalid_image',
        error: 'Image dimensions 1x1 are too small, both sides must be at least 8 pixels',
      }),
    )

    const provider = createProvider({ apiKey: 'k' })
    const events: unknown[] = []
    for await (const e of provider.chat({
      messages: [{ role: 'user', content: 'x' }],
      stream: false,
    })) {
      events.push(e)
    }
    // The generic "check the model and request parameters" text hid that the
    // ATTACHMENT was the cause (xAI rejects images < 8px/side or 512 px total).
    expectError(events, /attached image/i)
  })

  it('429 → "rate limit" client message (after retries exhausted)', async () => {
    // Retry backoffs are exhausted with fake timers: passing a caller signal
    // that fires during the backoff would now abort the request (the caller's
    // cancellation rethrows) rather than fast-forward the wait.
    vi.useFakeTimers()
    try {
      const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
      fetch.mockResolvedValue(jsonResponse(429, { error: { message: 'too many' } }))

      const provider = createProvider({ apiKey: 'k' })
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

  it('401 → "configuration error" (does NOT leak upstream message containing API key)', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(
      jsonResponse(401, { error: { message: 'Invalid API key xai-secret-1234' } }),
    )

    const provider = createProvider({ apiKey: 'k' })
    const events: unknown[] = []
    for await (const e of provider.chat({
      messages: [{ role: 'user', content: 'x' }],
      stream: false,
    })) {
      events.push(e)
    }
    const err = events.find((e) => (e as { type: string }).type === 'error') as { message: string }
    expect(err.message).toMatch(/configuration error/i)
    expect(err.message).not.toContain('xai-secret-1234')
  })

  it('400 + "context length" detail → "Conversation too long"', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(
      jsonResponse(400, { error: { message: 'maximum context length exceeded' } }),
    )

    const provider = createProvider({ apiKey: 'k' })
    const events: unknown[] = []
    for await (const e of provider.chat({
      messages: [{ role: 'user', content: 'x' }],
      stream: false,
    })) {
      events.push(e)
    }
    expectError(events, /Conversation too long/i)
  })

  it('503 → "temporarily overloaded" (after retries exhausted)', async () => {
    // Retry backoffs are exhausted with fake timers: passing a caller signal
    // that fires during the backoff would now abort the request (the caller's
    // cancellation rethrows) rather than fast-forward the wait.
    vi.useFakeTimers()
    try {
      const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
      fetch.mockResolvedValue(jsonResponse(503, { error: { message: 'overloaded' } }))

      const provider = createProvider({ apiKey: 'k' })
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

  it('a plain 400 (invalid param, not context-length) → distinct non-retryable message', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(jsonResponse(400, { error: { message: 'temperature must be <= 2' } }))

    const provider = createProvider({ apiKey: 'k' })
    const events: unknown[] = []
    for await (const e of provider.chat({
      messages: [{ role: 'user', content: 'x' }],
      stream: false,
    })) {
      events.push(e)
    }
    const err = events.find((e) => (e as { type: string }).type === 'error') as { message: string }
    expect(err.message).toBe('AI request was invalid — check the model and request parameters.')
  })

  it.each([404, 422])(
    'HTTP %i (retired/unknown model or invalid entity) → distinct non-retryable invalid-request message',
    async (status) => {
      const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
      fetch.mockResolvedValue(jsonResponse(status, { error: { message: 'model not found' } }))

      const provider = createProvider({ apiKey: 'k' })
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

  it('reports the upstream reason on an ordinary 429 that is still retried', async () => {
    vi.useFakeTimers()
    try {
      const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
      fetch.mockImplementation(() =>
        Promise.resolve(
          jsonResponse(429, {
            error: { type: 'rate_limit_error', message: 'too many requests' },
          }),
        ),
      )
      const rateLimits: unknown[] = []
      const provider = createProvider({
        apiKey: 'k',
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
      expect(rateLimits).toHaveLength(4)
      expect(rateLimits[0]).toMatchObject({
        status: 429,
        willRetry: true,
        upstreamError: { type: 'rate_limit_error', message: 'too many requests' },
      })
      expectError(events, /rate limit/i)
    } finally {
      vi.useRealTimers()
    }
  })

  it("reports xAI's top-level code and error-string shape on a rejected 429", async () => {
    vi.useFakeTimers()
    try {
      const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
      fetch
        .mockResolvedValueOnce(
          jsonResponse(429, { code: 'rate_limit_exceeded', error: 'Too many requests' }),
        )
        .mockResolvedValueOnce(jsonResponse(200, { choices: [{ message: { content: 'ok' } }] }))
      const rateLimits: unknown[] = []
      const provider = createProvider({
        apiKey: 'k',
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
      expect(rateLimits[0]).toMatchObject({
        status: 429,
        willRetry: true,
        upstreamError: { type: 'rate_limit_exceeded', message: 'Too many requests' },
      })
      expect(events).not.toContainEqual(expect.objectContaining({ type: 'error' }))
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
        const response = jsonResponse(429, { error: { message: 'too many' } })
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
      const provider = createProvider({ apiKey: 'k' })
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
      // No raw TypeError escaped the generator (a thrown read would reject the
      // whole iteration instead of yielding the error event asserted below).
      expectError(events, /rate limit/i)
      expect(events[events.length - 1]).toMatchObject({ type: 'error' })
    } finally {
      vi.useRealTimers()
    }
  })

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
        return Promise.resolve(
          jsonResponse(200, { choices: [{ message: { content: 'ok' } }], usage: {} }),
        )
      })

      const provider = createProvider({ apiKey: 'k' })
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

      await vi.advanceTimersByTimeAsync(500)
      expect(fetch).toHaveBeenCalledTimes(1)

      await vi.advanceTimersByTimeAsync(2_000)
      await eventsPromise
      expect(fetch).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('500 → generic "service error"', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(jsonResponse(500, { error: { message: 'oops' } }))

    const provider = createProvider({ apiKey: 'k' })
    const events: unknown[] = []
    for await (const e of provider.chat({
      messages: [{ role: 'user', content: 'x' }],
      stream: false,
    })) {
      events.push(e)
    }
    expectError(events, /service error/i)
  })
})

describe('chat() — streaming SSE parsing', () => {
  it('emits text events from delta.content lines', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(
      sseResponse([
        'data: ' + JSON.stringify({ choices: [{ delta: { content: 'Hel' } }] }),
        'data: ' + JSON.stringify({ choices: [{ delta: { content: 'lo' } }] }),
        'data: [DONE]',
      ]),
    )

    const provider = createProvider({ apiKey: 'k' })
    const events: unknown[] = []
    for await (const e of provider.chat({ messages: [{ role: 'user', content: 'h' }] })) {
      events.push(e)
    }
    const texts = events.filter((e) => (e as { type: string }).type === 'text')
    expect(texts).toEqual([
      { type: 'text', content: 'Hel' },
      { type: 'text', content: 'lo' },
    ])
  })

  it('skips malformed JSON data: lines silently', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(
      sseResponse([
        'data: not-json',
        'data: ' + JSON.stringify({ choices: [{ delta: { content: 'recovered' } }] }),
        'data: [DONE]',
      ]),
    )

    const provider = createProvider({ apiKey: 'k' })
    const events: unknown[] = []
    for await (const e of provider.chat({ messages: [{ role: 'user', content: 'h' }] })) {
      events.push(e)
    }
    const text = events.find((e) => (e as { type: string }).type === 'text')
    expect(text).toEqual({ type: 'text', content: 'recovered' })
  })

  it('aggregates tool_calls arguments across multiple deltas', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(
      sseResponse([
        'data: ' +
          JSON.stringify({
            choices: [
              {
                delta: {
                  tool_calls: [
                    { index: 0, id: 'call_x', function: { name: 'compute', arguments: '{"a":' } },
                  ],
                },
              },
            ],
          }),
        'data: ' +
          JSON.stringify({
            choices: [
              {
                delta: {
                  tool_calls: [{ index: 0, function: { arguments: '1,"b":2}' } }],
                },
                finish_reason: 'tool_calls',
              },
            ],
          }),
        'data: [DONE]',
      ]),
    )

    const provider = createProvider({ apiKey: 'k' })
    const events: unknown[] = []
    for await (const e of provider.chat({ messages: [{ role: 'user', content: 'h' }] })) {
      events.push(e)
    }
    const tool = events.find((e) => (e as { type: string }).type === 'tool_use') as {
      type: string
      id: string
      name: string
      input: unknown
    }
    expect(tool).toMatchObject({
      type: 'tool_use',
      id: 'call_x',
      name: 'compute',
      input: { a: 1, b: 2 },
    })
  })

  it('emits tool_use_start then tool_input_delta chunks before the final tool_use', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(
      sseResponse([
        'data: ' +
          JSON.stringify({
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: 'call_x',
                      function: { name: 'write_file', arguments: '{"path":' },
                    },
                  ],
                },
              },
            ],
          }),
        'data: ' +
          JSON.stringify({
            choices: [
              {
                delta: { tool_calls: [{ index: 0, function: { arguments: '"a.ts"}' } }] },
                finish_reason: 'tool_calls',
              },
            ],
          }),
        'data: [DONE]',
      ]),
    )

    const provider = createProvider({ apiKey: 'k' })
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
    // Each argument chunk streams as a tool_input_delta carrying real progress —
    // a char count, not the content. The counts sum to the full input length.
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

  it('extracts usage info from final chunk and emits done with token counts', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(
      sseResponse([
        'data: ' + JSON.stringify({ choices: [{ delta: { content: 'hi' } }] }),
        'data: ' +
          JSON.stringify({ usage: { prompt_tokens: 7, completion_tokens: 1 }, choices: [] }),
        'data: [DONE]',
      ]),
    )

    const provider = createProvider({ apiKey: 'k' })
    const events: unknown[] = []
    for await (const e of provider.chat({ messages: [{ role: 'user', content: 'h' }] })) {
      events.push(e)
    }
    const done = events.find((e) => (e as { type: string }).type === 'done') as {
      type: string
      usage: { inputTokens: number; outputTokens: number; cacheReadInputTokens?: number }
    }
    expect(done.usage).toEqual({ inputTokens: 7, outputTokens: 1, cacheReadInputTokens: 0 })
  })

  it('emits thinking events from delta.reasoning_content', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(
      sseResponse([
        'data: ' + JSON.stringify({ choices: [{ delta: { reasoning_content: 'step 1' } }] }),
        'data: ' + JSON.stringify({ choices: [{ delta: { content: 'answer' } }] }),
        'data: [DONE]',
      ]),
    )

    const provider = createProvider({ apiKey: 'k' })
    const events: { type: string; content?: string }[] = []
    for await (const e of provider.chat({ messages: [{ role: 'user', content: 'h' }] })) {
      events.push(e as { type: string; content?: string })
    }
    expect(events.find((e) => e.type === 'thinking')).toEqual({
      type: 'thinking',
      content: 'step 1',
    })
  })

  it('surfaces a mid-stream error chunk as an error event and stops (no misleading done)', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(
      sseResponse([
        'data: ' + JSON.stringify({ choices: [{ delta: { content: 'partial' } }] }),
        'data: ' +
          JSON.stringify({
            error: {
              message: 'Rate limit reached',
              type: 'rate_limit_error',
              code: 'rate_limit_exceeded',
            },
          }),
        'data: [DONE]',
      ]),
    )

    const provider = createProvider({ apiKey: 'k' })
    const events: Array<{ type: string; content?: string; message?: string; errorKey?: string }> =
      []
    for await (const e of provider.chat({ messages: [{ role: 'user', content: 'h' }] })) {
      events.push(e as { type: string })
    }

    // The partial content that arrived before the error is still surfaced.
    expect(events.find((e) => e.type === 'text')).toEqual({ type: 'text', content: 'partial' })
    // The mid-stream error becomes a real error event with the rate-limit client message.
    expect(events.find((e) => e.type === 'error')).toEqual({
      type: 'error',
      message: 'AI rate limit exceeded. Please try again shortly.',
      errorKey: 'ai.error.apiError',
    })
    // A truncated turn must NOT report as a successful completion.
    expect(events.find((e) => e.type === 'done')).toBeUndefined()
    // The stream stops at the error — it is the last event emitted.
    expect(events[events.length - 1].type).toBe('error')
  })
})

// ---------------------------------------------------------------------------
// Per-call correlation — a reply is nameable to the request that asked for it
// ---------------------------------------------------------------------------
// 2026-10-16 (x0 `xr-molecule-flash-m87`): a conversation was handed a complete
// foreign completion on a stream whose own usage matched its context exactly,
// and nothing on the platform recorded which upstream response it was. These
// pin both halves of the fix: the request carries OUR id, and the reply reports
// the provider's own ids back on `done`.
describe('chat() — per-call correlation', () => {
  it('sends the caller’s request id and reports the provider’s ids on done', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(
      sseResponse([
        'data: {"id":"cmpl-abc","model":"served-model","choices":[{"delta":{"content":"hi"}}]}',
        'data: [DONE]',
      ]),
    )
    let done: { provider?: Record<string, string> } | undefined
    for await (const event of createProvider({ apiKey: 'k' }).chat({
      messages: [{ role: 'user', content: 'hi' }],
      stream: true,
      requestId: 'req-abc',
    })) {
      if (event.type === 'done') done = event as unknown as { provider?: Record<string, string> }
    }

    const headers = (fetch.mock.calls[0][1] as RequestInit).headers as Record<string, string>
    expect(headers['X-Mol-Request-Id']).toBe('req-abc')
    expect(done?.provider).toEqual(
      expect.objectContaining({
        requestId: 'req-abc',
        responseId: 'cmpl-abc',
        model: 'served-model',
      }),
    )
  })

  it('refuses a reply whose echoed identity is not ours, instead of streaming it on', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(
      sseResponse([
        'data: {"user":"mol_someone_else","choices":[{"delta":{"content":"their answer"}}]}',
        'data: [DONE]',
      ]),
    )
    let sawText = false
    let sawError = false
    for await (const event of createProvider({ apiKey: 'k' }).chat({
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
    provider: ReturnType<typeof createProvider>,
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

  beforeEach(() => {
    vi.clearAllMocks()
  })

  // -- Pre-response transport failure --

  it('yields the sanitized error event when the request fails before any response arrives', async () => {
    // A transport failure BEFORE the headers — DNS, TLS, ECONNREFUSED, a proxy
    // cut — rejects `fetch` itself. Every other failure of chat() answers with
    // this sanitized event; the raw `TypeError: fetch failed` must not escape
    // the generator carrying no errorKey.
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockRejectedValue(new TypeError('fetch failed'))

    const provider = createProvider({ apiKey: 'k' })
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

    const provider = createProvider({ apiKey: 'k' })
    const events = await collectAll(provider, {})

    expect(events.find((e) => e.type === 'error')).toMatchObject({
      type: 'error',
      errorKey: 'ai.error.apiError',
    })
  })

  it('rethrows when the CALLER aborted before any response arrived', async () => {
    // The caller's own abort stays the caller's to handle in this phase too,
    // exactly as it is mid-stream: the bond never converts it into an API-error
    // event on their behalf.
    const controller = new AbortController()
    controller.abort()
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockRejectedValue(new DOMException('This operation was aborted', 'AbortError'))

    const provider = createProvider({ apiKey: 'k' })
    await expect(collectAll(provider, { signal: controller.signal })).rejects.toThrow(/aborted/)
  })

  // -- Mid-stream body death --

  it('a body that dies MID-STREAM yields the error event instead of a raw TypeError escaping the generator', async () => {
    // A connection reset / proxy cut after the 200 OK rejects reader.read().
    // Every other failure of chat() answers with the sanitized error event;
    // the mid-stream body death must not throw raw out of chat().
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue({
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

    const provider = createProvider({ apiKey: 'k' })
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

    const provider = createProvider({ apiKey: 'k' })
    const events = await collectAll(provider, {})

    expect(events.find((e) => e.type === 'error')).toMatchObject({
      type: 'error',
      errorKey: 'ai.error.apiError',
    })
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

    const provider = createProvider({ apiKey: 'k' })
    await expect(collectAll(provider, { signal: controller.signal })).rejects.toThrow()
  })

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

    const provider = createProvider({ apiKey: 'k' })
    const events = await collectAll(provider, {})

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
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(new Response('<html>proxy interstitial</html>', { status: 200 }))

    const provider = createProvider({ apiKey: 'k' })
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

    const provider = createProvider({ apiKey: 'k' })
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
        const provider = createProvider({ apiKey: 'k' })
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

      const provider = createProvider({ apiKey: 'k' })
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

      const provider = createProvider({ apiKey: 'k' })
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

      const provider = createProvider({ apiKey: 'k' })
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
})

// ---------------------------------------------------------------------------
// Attachments the API cannot carry become visible placeholders, never a
// silent drop.
// ---------------------------------------------------------------------------

describe('chat() — unsupported attachment blocks become visible placeholders', () => {
  it('turns document, audio, and video blocks into text parts the model can see', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(
      jsonResponse(200, { choices: [{ message: { content: 'ok' } }], usage: {} }),
    )

    const provider = createProvider({ apiKey: 'k' })
    for await (const _ of provider.chat({
      stream: false,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'see these' },
            { type: 'document', mediaType: 'application/pdf', data: 'QUJD' },
            { type: 'audio', mediaType: 'audio/wav', data: 'REVG' },
            { type: 'video', mediaType: 'video/mp4', data: 'R0hJ' },
          ],
        },
      ],
    })) {
      // drain
    }
    const body = JSON.parse((fetch.mock.calls[0][1] as RequestInit).body as string)
    const parts = body.messages[0].content as Array<{ type: string; text?: string }>
    // The message carries the SAME number of parts the caller sent — nothing
    // silently dropped — and each unsupported attachment is a visible text
    // placeholder naming its type.
    expect(parts).toHaveLength(4)
    expect(parts[1]).toEqual({
      type: 'text',
      text: '[Document attachment (application/pdf) — not supported by this provider]',
    })
    expect(parts[2]).toEqual({
      type: 'text',
      text: '[Audio attachment (audio/wav) — not supported by this provider]',
    })
    expect(parts[3]).toEqual({
      type: 'text',
      text: '[Video attachment (video/mp4) — not supported by this provider]',
    })
  })
})

// ---------------------------------------------------------------------------
// Server-side tools: a server tool rides ONLY the Responses path on xAI's own
// host — chat completions rejects every server-tool marker with the vendor's
// own 4xx (verified live 2026-12-06: `web_search` -> 422 "unknown variant
// `web_search`, expected `function` or `live_search`", the retired
// `live_search` shape -> 410 "Live search is deprecated. Please switch to the
// Agent Tools API"). The wire shapes, metering, and custom-host dropping of
// the Responses transport are covered in responses.test.ts.
// ---------------------------------------------------------------------------

describe('chat() — server-side tools (web_search)', () => {
  const providerWith = (config: Record<string, unknown> = {}) =>
    createProvider({ apiKey: 'k', ...config })

  async function drain(params: Record<string, unknown>): Promise<{
    events: Array<{ type: string; usage?: Record<string, unknown> }>
  }> {
    const events: Array<{ type: string; usage?: Record<string, unknown> }> = []
    const provider = providerWith()
    for await (const e of provider.chat({
      messages: [{ role: 'user', content: 'h' }],
      ...params,
    })) {
      events.push(e as { type: string; usage?: Record<string, unknown> })
    }
    return { events }
  }

  function fetchMock(): ReturnType<typeof vi.fn> {
    return globalThis.fetch as ReturnType<typeof vi.fn>
  }

  it('routes a streaming request with a server tool on the official host to /v1/responses', async () => {
    const fetch = fetchMock()
    fetch.mockResolvedValue(sseResponse(['data: [DONE]']))
    await drain({ serverTools: [{ type: 'web_search', name: 'web_search' }] })
    // Web search lives on /v1/responses only; chat completions never sees a
    // server tool on the official host any more.
    expect(fetch.mock.calls[0][0]).toBe('https://api.x.ai/v1/responses')
  })

  it.each([true, false])(
    'ignores a tool count on a request that asked for no server tool (stream=%s)',
    async (stream) => {
      const fetch = fetchMock()
      const usage = {
        prompt_tokens: 5,
        completion_tokens: 2,
        num_server_side_tools_used: 2,
      }
      fetch.mockResolvedValue(
        stream
          ? sseResponse([
              'data: ' + JSON.stringify({ choices: [{ delta: { content: 'hi' } }] }),
              'data: ' + JSON.stringify({ choices: [], usage }),
              'data: [DONE]',
            ])
          : jsonResponse(200, { choices: [{ message: { content: 'hi' } }], usage }),
      )

      const { events } = await drain({ stream })

      const done = events.at(-1) as { type: string; usage: Record<string, unknown> }
      expect(done.type).toBe('done')
      expect(done.usage).not.toHaveProperty('webSearchRequests')
    },
  )
})
