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

import { getEventListeners } from 'node:events'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { AITool, ChatMessage } from '@molecule/api-ai'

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
  it('returns a provider with name "minimax"', () => {
    expect(createProvider({ apiKey: 'k' }).name).toBe('minimax')
  })

  it('falls back to MINIMAX_API_KEY env var when no config', () => {
    const prev = process.env.MINIMAX_API_KEY
    process.env.MINIMAX_API_KEY = 'env-key'
    try {
      expect(createProvider().name).toBe('minimax')
    } finally {
      if (prev === undefined) delete process.env.MINIMAX_API_KEY
      else process.env.MINIMAX_API_KEY = prev
    }
  })

  it('throws naming MINIMAX_API_KEY when no key is configured (config or env)', () => {
    const prev = process.env.MINIMAX_API_KEY
    delete process.env.MINIMAX_API_KEY
    try {
      expect(() => createProvider()).toThrow(/MINIMAX_API_KEY/)
    } finally {
      if (prev === undefined) delete process.env.MINIMAX_API_KEY
      else process.env.MINIMAX_API_KEY = prev
    }
  })
})

describe('chat()', () => {
  it('disables M3 thinking on re-hosts too — family gate uses the CANONICAL id, not the mapped one', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(
      jsonResponse(200, { choices: [{ message: { content: 'hi' } }], usage: {} }),
    )
    const provider = createProvider({
      apiKey: 'k',
      modelMap: { 'minimax-m3': 'MiniMaxAI/MiniMax-M3' },
    })
    for await (const _ of provider.chat({
      messages: [{ role: 'user', content: 'h' }],
      model: 'minimax-m3',
      stream: false,
    })) {
      // drain
    }
    const body = JSON.parse((fetch.mock.calls[0][1] as RequestInit).body as string)
    expect(body.model).toBe('MiniMaxAI/MiniMax-M3')
    // Gating on the MAPPED id skipped this on every US turn, leaving thinking
    // defaulted ON — unrequested reasoning tokens on the default region.
    expect(body.thinking).toEqual({ type: 'disabled' })
    // Re-hosts ignore `thinking` and only honor the chat-template kwarg — both
    // ride together (the native host accepts the combo).
    expect(body.chat_template_kwargs).toEqual({ enable_thinking: false })
  })

  it("maps toolChoice 'required' and named-tool forms to tool_choice", async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockImplementation(() =>
      Promise.resolve(jsonResponse(200, { choices: [{ message: { content: 'hi' } }], usage: {} })),
    )
    const provider = createProvider({ apiKey: 'k' })
    // A real caller's tool carries its execute callback; this test only maps the
    // request body, so the callback is never invoked.
    const tools: AITool[] = [
      {
        name: 'ask_user',
        description: 'Ask',
        parameters: { type: 'object', properties: {} },
        execute: async () => ({}),
      },
    ]
    for await (const _ of provider.chat({
      messages: [{ role: 'user', content: 'h' }],
      tools,
      toolChoice: 'required',
      stream: false,
    })) {
      // drain
    }
    // Discovery mode depends on this — with tool_choice omitted the forced
    // ask_user turn silently degraded to narration.
    expect(JSON.parse((fetch.mock.calls[0][1] as RequestInit).body as string).tool_choice).toBe(
      'required',
    )
    for await (const _ of provider.chat({
      messages: [{ role: 'user', content: 'h' }],
      tools,
      toolChoice: { type: 'tool', name: 'ask_user' },
      stream: false,
    })) {
      // drain
    }
    expect(JSON.parse((fetch.mock.calls[1][1] as RequestInit).body as string).tool_choice).toEqual({
      type: 'function',
      function: { name: 'ask_user' },
    })
  })

  it('forwards image blocks for the multimodal lines (M3, M3.1-Flash, M4) and still drops them for M2.x', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockImplementation(() =>
      Promise.resolve(jsonResponse(200, { choices: [{ message: { content: 'hi' } }], usage: {} })),
    )
    const provider = createProvider({ apiKey: 'k' })
    const imageMessage = {
      role: 'user' as const,
      content: [
        { type: 'image' as const, mediaType: 'image/png', data: 'aWJt' },
        { type: 'text' as const, text: 'what is this?' },
      ],
    }
    const multimodal = ['minimax-m3', 'minimax-m3.1-flash', 'minimax-m4']
    for (const model of multimodal) {
      for await (const _ of provider.chat({
        messages: [imageMessage],
        model,
        stream: false,
      })) {
        // drain
      }
    }
    // Silently dropping the image made the model answer blind to attachments.
    for (const [i, model] of multimodal.entries()) {
      const body = JSON.parse((fetch.mock.calls[i][1] as RequestInit).body as string)
      expect(body.messages[0].content, model).toEqual([
        { type: 'image_url', image_url: { url: 'data:image/png;base64,aWJt' } },
        { type: 'text', text: 'what is this?' },
      ])
    }
    for await (const _ of provider.chat({
      messages: [imageMessage],
      model: 'minimax-m2.7',
      stream: false,
    })) {
      // drain
    }
    const m2Body = JSON.parse(
      (fetch.mock.calls[multimodal.length][1] as RequestInit).body as string,
    )
    expect(m2Body.messages[0].content).toBe('what is this?')
  })

  it('POSTs to default baseUrl https://api.minimax.io/v1/chat/completions with Bearer auth', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(
      jsonResponse(200, { choices: [{ message: { content: 'hi' } }], usage: {} }),
    )

    const provider = createProvider({ apiKey: 'mini-key' })
    for await (const _ of provider.chat({
      messages: [{ role: 'user', content: 'h' }],
      stream: false,
    })) {
      // drain
    }
    const [url, init] = fetch.mock.calls[0]
    expect(url).toBe('https://api.minimax.io/v1/chat/completions')
    expect(((init as RequestInit).headers as Record<string, string>).Authorization).toBe(
      'Bearer mini-key',
    )
  })

  it('honours MINIMAX_BASE_URL env var', async () => {
    const prev = process.env.MINIMAX_BASE_URL
    process.env.MINIMAX_BASE_URL = 'https://gateway.broker'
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
      if (prev === undefined) delete process.env.MINIMAX_BASE_URL
      else process.env.MINIMAX_BASE_URL = prev
    }
  })

  it('config.baseUrl takes precedence over MINIMAX_BASE_URL env var', async () => {
    const prev = process.env.MINIMAX_BASE_URL
    process.env.MINIMAX_BASE_URL = 'https://env.broker'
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
      if (prev === undefined) delete process.env.MINIMAX_BASE_URL
      else process.env.MINIMAX_BASE_URL = prev
    }
  })

  it('defaults model to minimax-m4', async () => {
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
    expect(body.model).toBe('minimax-m4')
    // The default model must be a line the bond KNOWS: an unmapped id throws
    // (see below), so a stale default would fail every model-less call.
    expect(body.thinking).toEqual({ type: 'adaptive' })
  })

  it('uses max_completion_tokens (not max_tokens)', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(
      jsonResponse(200, { choices: [{ message: { content: 'h' } }], usage: {} }),
    )
    const provider = createProvider({ apiKey: 'k' })
    for await (const _ of provider.chat({
      messages: [{ role: 'user', content: 'h' }],
      maxTokens: 800,
      stream: false,
    })) {
      // drain
    }
    const body = JSON.parse((fetch.mock.calls[0][1] as RequestInit).body as string)
    expect(body.max_completion_tokens).toBe(800)
    expect(body.max_tokens).toBeUndefined()
  })

  it('places system prompt as leading {role:system}', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(
      jsonResponse(200, { choices: [{ message: { content: 'h' } }], usage: {} }),
    )
    const provider = createProvider({ apiKey: 'k' })
    for await (const _ of provider.chat({
      messages: [{ role: 'user', content: 'h' }],
      system: 'rules',
      stream: false,
    })) {
      // drain
    }
    const body = JSON.parse((fetch.mock.calls[0][1] as RequestInit).body as string)
    expect(body.messages[0]).toEqual({ role: 'system', content: 'rules' })
  })

  describe('system-role message delivery', () => {
    async function messagesBody(params: {
      messages: ChatMessage[]
      system?: string
    }): Promise<Array<Record<string, unknown>>> {
      const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
      fetch.mockResolvedValue(
        jsonResponse(200, { choices: [{ message: { content: 'h' } }], usage: {} }),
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

  it('formats tools as {type:function, function:{...}}', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(
      jsonResponse(200, { choices: [{ message: { content: 'h' } }], usage: {} }),
    )
    const provider = createProvider({ apiKey: 'k' })
    for await (const _ of provider.chat({
      messages: [{ role: 'user', content: 'h' }],
      stream: false,
      // execute is never invoked — this test only checks the outbound tool shape.
      tools: [
        {
          name: 'add',
          description: 'sum',
          parameters: { type: 'object' },
          execute: async () => ({}),
        },
      ],
    })) {
      // drain
    }
    const body = JSON.parse((fetch.mock.calls[0][1] as RequestInit).body as string)
    expect(body.tools[0]).toEqual({
      type: 'function',
      function: { name: 'add', description: 'sum', parameters: { type: 'object' } },
    })
  })

  it('non-streaming emits text + done with usage', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(
      jsonResponse(200, {
        choices: [{ message: { content: 'Yo' } }],
        usage: { prompt_tokens: 2, completion_tokens: 1 },
      }),
    )
    const provider = createProvider({ apiKey: 'k' })
    const events: unknown[] = []
    for await (const e of provider.chat({
      messages: [{ role: 'user', content: 'h' }],
      stream: false,
    })) {
      events.push(e)
    }
    expect(events).toEqual([
      { type: 'text', content: 'Yo' },
      { type: 'done', usage: { inputTokens: 2, outputTokens: 1 } },
    ])
  })

  it('streaming parses delta.content from SSE lines', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(
      sseResponse([
        'data: ' + JSON.stringify({ choices: [{ delta: { content: 'one' } }] }),
        'data: ' + JSON.stringify({ choices: [{ delta: { content: 'two' } }] }),
        'data: [DONE]',
      ]),
    )
    const provider = createProvider({ apiKey: 'k' })
    const events: unknown[] = []
    for await (const e of provider.chat({ messages: [{ role: 'user', content: 'h' }] })) {
      events.push(e)
    }
    expect(events.filter((e) => (e as { type: string }).type === 'text')).toEqual([
      { type: 'text', content: 'one' },
      { type: 'text', content: 'two' },
    ])
  })

  it('streaming: a mid-stream error chunk yields partial text then a real error, no done', async () => {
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
      events.push(e as (typeof events)[number])
    }

    // Partial content before the error is preserved.
    const text = events
      .filter((e) => e.type === 'text')
      .map((e) => e.content)
      .join('')
    expect(text).toContain('partial')

    // The dropped error is surfaced as a real error event with the rate-limit copy.
    const err = events.find((e) => e.type === 'error')
    expect(err).toEqual({
      type: 'error',
      message: 'AI rate limit exceeded. Please try again shortly.',
      errorKey: 'ai.error.apiError',
    })

    // The truncated turn must NOT report as a successful completion.
    expect(events.some((e) => e.type === 'done')).toBe(false)
    // And the error must be the terminal event.
    expect(events[events.length - 1]).toBe(err)
  })

  it('401 → "configuration error" without leaking upstream API key', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(
      jsonResponse(401, { error: { message: 'Invalid token mini-secret-9999' } }),
    )
    const provider = createProvider({ apiKey: 'k' })
    const events: unknown[] = []
    for await (const e of provider.chat({
      messages: [{ role: 'user', content: 'h' }],
      stream: false,
    })) {
      events.push(e)
    }
    const err = events.find((e) => (e as { type: string }).type === 'error') as { message: string }
    expect(err.message).toMatch(/configuration error/i)
    expect(err.message).not.toContain('mini-secret-9999')
  })

  it('400 + "context length" → "Conversation too long"', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(jsonResponse(400, { error: { message: 'context length exceeded' } }))
    const provider = createProvider({ apiKey: 'k' })
    const events: unknown[] = []
    for await (const e of provider.chat({
      messages: [{ role: 'user', content: 'h' }],
      stream: false,
    })) {
      events.push(e)
    }
    const err = events.find((e) => (e as { type: string }).type === 'error') as { message: string }
    expect(err.message).toMatch(/Conversation too long/i)
  })

  it('a plain 400 (invalid param, not context-length) → distinct non-retryable message', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(jsonResponse(400, { error: { message: 'temperature must be <= 2' } }))
    const provider = createProvider({ apiKey: 'k' })
    const events: unknown[] = []
    for await (const e of provider.chat({
      messages: [{ role: 'user', content: 'h' }],
      stream: false,
    })) {
      events.push(e)
    }
    const err = events.find((e) => (e as { type: string }).type === 'error') as { message: string }
    expect(err.message).toBe('AI request was invalid — check the model and request parameters.')
  })

  it.each([404, 422])(
    'HTTP %i (retired/unknown model or invalid entity) → non-retryable invalid-request message',
    async (status) => {
      const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
      fetch.mockResolvedValue(jsonResponse(status, { error: { message: 'model not found' } }))
      const provider = createProvider({ apiKey: 'k' })
      const events: unknown[] = []
      for await (const e of provider.chat({
        messages: [{ role: 'user', content: 'h' }],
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
            error: {
              code: 'rate_limit_exceeded',
              message: 'Rate limit reached for requests.',
            },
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
          messages: [{ role: 'user', content: 'h' }],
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
        upstreamError: {
          type: 'rate_limit_exceeded',
          message: 'Rate limit reached for requests.',
        },
      })
      const err = events.find((e) => (e as { type: string }).type === 'error') as {
        message: string
      }
      expect(err.message).toBe('AI rate limit exceeded. Please try again shortly.')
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
      const provider = createProvider({ apiKey: 'k' })
      const eventsPromise = (async () => {
        const events: unknown[] = []
        for await (const e of provider.chat({
          messages: [{ role: 'user', content: 'h' }],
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
      expect(err.message).toBe('AI rate limit exceeded. Please try again shortly.')
      // No raw TypeError escaped the generator (a thrown read would reject the
      // whole iteration instead of yielding the error event above).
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
        return Promise.resolve(jsonResponse(200, { choices: [{ message: { content: 'ok' } }] }))
      })

      const provider = createProvider({ apiKey: 'k' })
      const eventsPromise = (async () => {
        const events: unknown[] = []
        for await (const e of provider.chat({
          messages: [{ role: 'user', content: 'h' }],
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

  it('M3: thinking requested → thinking adaptive; omitted → explicitly disabled', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    // Fresh Response per call — a Body can only be consumed once.
    fetch.mockImplementation(() =>
      jsonResponse(200, { choices: [{ message: { content: 'h' } }], usage: {} }),
    )
    const provider = createProvider({ apiKey: 'k' })
    for await (const _ of provider.chat({
      model: 'minimax-m3',
      messages: [{ role: 'user', content: 'h' }],
      stream: false,
      thinking: { type: 'enabled', budgetTokens: 16_000 },
    })) {
      // drain
    }
    let body = JSON.parse((fetch.mock.calls[0][1] as RequestInit).body as string)
    // MiniMax has no reasoning_effort; M3's control is thinking.type.
    expect(body.thinking).toEqual({ type: 'adaptive' })
    expect(body.reasoning_effort).toBeUndefined()
    // Thinking must land in reasoning_content, not inline <think> text.
    expect(body.reasoning_split).toBe(true)

    // Omitted thinking → M3 is explicitly disabled (the OpenAI-compatible
    // endpoint would otherwise default to adaptive).
    for await (const _ of provider.chat({
      model: 'minimax-m3',
      messages: [{ role: 'user', content: 'h' }],
      stream: false,
    })) {
      // drain
    }
    body = JSON.parse((fetch.mock.calls[1][1] as RequestInit).body as string)
    expect(body.thinking).toEqual({ type: 'disabled' })
  })

  it('M2.x: never sends a thinking param (always-on upstream, not configurable)', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(
      jsonResponse(200, { choices: [{ message: { content: 'h' } }], usage: {} }),
    )
    const provider = createProvider({ apiKey: 'k' })
    for await (const _ of provider.chat({
      model: 'minimax-m2.7',
      messages: [{ role: 'user', content: 'h' }],
      stream: false,
    })) {
      // drain
    }
    const body = JSON.parse((fetch.mock.calls[0][1] as RequestInit).body as string)
    expect(body.thinking).toBeUndefined()
    expect(body.reasoning_effort).toBeUndefined()
    expect(body.reasoning_split).toBe(true)
  })

  // The `effort` line: M3.1-Flash (2026-10-19) and M4 (2026-12-03) — both
  // documented as always-thinking with depth via reasoning_effort.
  const EFFORT_LINE_MODELS = ['minimax-m3.1-flash', 'minimax-m4', 'MiniMax-M4']

  for (const model of EFFORT_LINE_MODELS) {
    it(`${model}: thinking requested → adaptive + reasoning_effort; omitted → adaptive, never disabled`, async () => {
      const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
      // Fresh Response per call — a Body can only be consumed once.
      fetch.mockImplementation(() =>
        jsonResponse(200, { choices: [{ message: { content: 'h' } }], usage: {} }),
      )
      const provider = createProvider({ apiKey: 'k' })
      for await (const _ of provider.chat({
        model,
        messages: [{ role: 'user', content: 'h' }],
        stream: false,
        thinking: { type: 'enabled', budgetTokens: 16_000, effort: 'high' },
      })) {
        // drain
      }
      let body = JSON.parse((fetch.mock.calls[0][1] as RequestInit).body as string)
      // Always thinks; depth arrives via reasoning_effort, and the budgetTokens
      // half of the thinking block is NOT a MiniMax param.
      expect(body.model).toBe(model)
      expect(body.thinking).toEqual({ type: 'adaptive' })
      expect(body.reasoning_effort).toBe('high')
      expect(body.reasoning_split).toBe(true)
      // Never the re-host disable kwarg — enable_thinking:false would contradict
      // a model whose thinking cannot be turned off.
      expect(body.chat_template_kwargs).toBeUndefined()

      // Thinking omitted (discovery/commit-message shapes): `disabled` is a 400
      // on these models ("requires adaptive thinking"), so adaptive is sent even
      // without a request, and the upstream effort default (max) applies.
      for await (const _ of provider.chat({
        model,
        messages: [{ role: 'user', content: 'h' }],
        stream: false,
      })) {
        // drain
      }
      body = JSON.parse((fetch.mock.calls[1][1] as RequestInit).body as string)
      expect(body.thinking).toEqual({ type: 'adaptive' })
      expect(body.reasoning_effort).toBeUndefined()
      expect(body.chat_template_kwargs).toBeUndefined()
    })
  }

  it('refuses an M-series id no line knows, before any request goes out', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    const provider = createProvider({ apiKey: 'k' })
    // Guessing the M2 shape here would drop every image and ignore the effort
    // level with no error anywhere — the defect class `modelLine` exists to end.
    let thrown: unknown
    try {
      for await (const _ of provider.chat({
        model: 'minimax-m5',
        messages: [{ role: 'user', content: 'h' }],
        stream: false,
      })) {
        // drain
      }
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeInstanceOf(Error)
    expect((thrown as Error).message).toContain('minimax-m5')
    expect((thrown as Error).message).toContain('modelLine() in provider.ts')
    expect(fetch).not.toHaveBeenCalled()

    // A non-M-series id is not a generation this table could know — it keeps
    // the pre-table behaviour (goes out as M2 does) instead of refusing.
    fetch.mockResolvedValue(
      jsonResponse(200, { choices: [{ message: { content: 'h' } }], usage: {} }),
    )
    for await (const _ of provider.chat({
      model: 'MiniMax-Text-01',
      messages: [{ role: 'user', content: 'h' }],
      stream: false,
    })) {
      // drain
    }
    const body = JSON.parse((fetch.mock.calls[0][1] as RequestInit).body as string)
    expect(body.model).toBe('MiniMax-Text-01')
    expect(body.thinking).toBeUndefined()
  })
})

// ---------------------------------------------------------------------------
// Transport robustness — the same failure contract the Anthropic bond keeps:
// every failure of chat() answers with the sanitized error event (message +
// errorKey) except the CALLER's own abort, which is rethrown.
// ---------------------------------------------------------------------------
describe('chat() — transport robustness', () => {
  it('yields the sanitized error event when the request fails before any response arrives', async () => {
    // A transport failure BEFORE the headers — DNS, TLS, ECONNREFUSED, a proxy
    // cut — rejects `fetch` itself. Every other failure of chat() answers with
    // the sanitized event; a raw `TypeError: fetch failed` carries no errorKey.
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockRejectedValue(new TypeError('fetch failed'))
    const provider = createProvider({ apiKey: 'k' })
    const events: unknown[] = []
    for await (const e of provider.chat({
      messages: [{ role: 'user', content: 'h' }],
      stream: false,
    })) {
      events.push(e)
    }
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      type: 'error',
      message: 'AI service error. Please try again.',
      errorKey: 'ai.error.apiError',
    })
    // One attempt: a request that never reached the API is not a retryable
    // rate-limit answer, and the retry loop never sees its status.
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('types the bond DEFAULT timeout firing before the response as the sanitized error event', async () => {
    // MiniMax's own 5-minute AbortSignal.timeout (no caller signal passed)
    // firing while awaiting the response headers rejects fetch the same way —
    // it is a deadline, not a cancellation, and must answer with the event.
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockRejectedValue(
      new DOMException('The operation was aborted due to timeout', 'TimeoutError'),
    )
    const provider = createProvider({ apiKey: 'k' })
    const events: unknown[] = []
    for await (const e of provider.chat({
      messages: [{ role: 'user', content: 'h' }],
      stream: false,
    })) {
      events.push(e)
    }
    expect(events[0]).toMatchObject({
      type: 'error',
      message: 'AI service error. Please try again.',
      errorKey: 'ai.error.apiError',
    })
  })

  it('rethrows when the CALLER aborted before any response arrived', async () => {
    // The caller's own abort stays the caller's to handle in this phase too,
    // exactly as it is mid-stream: the bond never converts it into an API-error
    // event on their behalf.
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    const controller = new AbortController()
    controller.abort()
    fetch.mockRejectedValue(new DOMException('This operation was aborted', 'AbortError'))
    const provider = createProvider({ apiKey: 'k' })
    await expect(
      (async () => {
        for await (const _ of provider.chat({
          messages: [{ role: 'user', content: 'h' }],
          stream: false,
          signal: controller.signal,
        })) {
          // drain
        }
      })(),
    ).rejects.toThrow(/aborted/)
  })

  it('a body that dies MID-STREAM yields the error event instead of a raw TypeError escaping the generator', async () => {
    // A connection reset / proxy cut after the 200 OK rejects reader.read().
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Headers(),
      body: {
        getReader: () => ({
          read: () => Promise.reject(new TypeError('terminated')),
          cancel: vi.fn().mockResolvedValue(undefined),
          releaseLock: () => {},
        }),
      },
    })
    const provider = createProvider({ apiKey: 'k' })
    const events: unknown[] = []
    for await (const e of provider.chat({ messages: [{ role: 'user', content: 'h' }] })) {
      events.push(e)
    }
    expect(events.find((e) => (e as { type: string }).type === 'error')).toMatchObject({
      type: 'error',
      message: 'AI service error. Please try again.',
      errorKey: 'ai.error.apiError',
    })
    // No misleading done after the failure.
    expect(events.some((e) => (e as { type: string }).type === 'done')).toBe(false)
  })

  it('the bond DEFAULT timeout firing mid-stream yields the error event (the caller never aborted)', async () => {
    // Same shape as the network death, driven by the provider's OWN 5-minute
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
          cancel: vi.fn().mockResolvedValue(undefined),
          releaseLock: () => {},
        }),
      },
    })
    const provider = createProvider({ apiKey: 'k' })
    const events: unknown[] = []
    for await (const e of provider.chat({ messages: [{ role: 'user', content: 'h' }] })) {
      events.push(e)
    }
    expect(events.find((e) => (e as { type: string }).type === 'error')).toMatchObject({
      type: 'error',
      errorKey: 'ai.error.apiError',
    })
  })

  it('rethrows when the CALLER signal aborted mid-stream (the caller owns that abort)', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    const controller = new AbortController()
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
          cancel: vi.fn().mockResolvedValue(undefined),
          releaseLock: () => {},
        }),
      },
    })
    const provider = createProvider({ apiKey: 'k' })
    await expect(
      (async () => {
        for await (const _ of provider.chat({
          messages: [{ role: 'user', content: 'h' }],
          signal: controller.signal,
        })) {
          // drain
        }
      })(),
    ).rejects.toThrow()
  })

  it('a 2xx body that is not JSON (stream:false) yields an error event, not a thrown SyntaxError', async () => {
    // A proxy/WAF interstitial on a 200 must yield the error event like every
    // other failure — a raw SyntaxError carries no errorKey.
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(new Response('<html>proxy interstitial</html>', { status: 200 }))
    const provider = createProvider({ apiKey: 'k' })
    const events: unknown[] = []
    for await (const e of provider.chat({
      messages: [{ role: 'user', content: 'h' }],
      stream: false,
    })) {
      events.push(e)
    }
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      type: 'error',
      message: 'AI service error. Please try again.',
      errorKey: 'ai.error.apiError',
    })
  })

  it('a non-2xx error body that dies mid-read yields an error event, not a thrown TypeError', async () => {
    // The status is already known; an unreadable detail may only downgrade the
    // message — it must never escape as a raw `TypeError: terminated`.
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue({
      ok: false,
      status: 500,
      statusText: 'Internal Server Error',
      text: vi.fn().mockRejectedValue(new TypeError('terminated')),
      headers: new Headers(),
      body: null,
    })
    const provider = createProvider({ apiKey: 'k' })
    const events: unknown[] = []
    for await (const e of provider.chat({
      messages: [{ role: 'user', content: 'h' }],
      stream: false,
    })) {
      events.push(e)
    }
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ type: 'error', errorKey: 'ai.error.apiError' })
  })

  it('CANCELS the response body when a mid-stream error event stops the stream early', async () => {
    // The generator returns at the SSE `error` event while the body still has
    // unread stream behind it. A live-but-unread body holds its connection out
    // of the pool until GC reclaims it.
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    const cancel = vi.fn().mockResolvedValue(undefined)
    const releaseLock = vi.fn()
    const text =
      'data: ' +
      JSON.stringify({ choices: [{ delta: { content: 'partial' } }] }) +
      '\n' +
      'data: ' +
      JSON.stringify({ error: { message: 'Rate limit reached', type: 'rate_limit_error' } }) +
      '\n'
    let sent = false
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
    const events: unknown[] = []
    for await (const e of provider.chat({ messages: [{ role: 'user', content: 'h' }] })) {
      events.push(e)
    }
    expect(events.find((e) => (e as { type: string }).type === 'error')).toBeDefined()
    // The unread remainder of the body was released, then the lock dropped.
    expect(cancel).toHaveBeenCalledTimes(1)
    expect(releaseLock).toHaveBeenCalledTimes(1)
    expect(events.some((e) => (e as { type: string }).type === 'done')).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// Retry backoff abort contract — the caller's abort during the sleep between
// retries is the caller's to see, never the discarded 429's error event.
// ---------------------------------------------------------------------------
describe('chat() — retry backoff abort contract', () => {
  it("rethrows the CALLER's abort during the backoff sleep instead of the discarded 429's rate-limit message", async () => {
    vi.useFakeTimers()
    try {
      const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
      fetch.mockResolvedValue(jsonResponse(429, { error: { message: 'slow down' } }))
      const controller = new AbortController()
      const provider = createProvider({ apiKey: 'k' })
      const eventsPromise = (async () => {
        const events: unknown[] = []
        for await (const e of provider.chat({
          messages: [{ role: 'user', content: 'h' }],
          signal: controller.signal,
          stream: false,
        })) {
          events.push(e)
        }
        return events
      })()
      // The assertion is attached BEFORE the abort: the rejection lands during
      // the timer advance below, and an unwatched rejection is reported as an
      // unhandled error even though the test then passes.
      const aborting = expect(eventsPromise).rejects.toThrow('caller stopped')
      // Let the provider take the 429, read its body and enter the backoff
      // sleep, then abort the way a caller that gave up would.
      await vi.advanceTimersByTimeAsync(0)
      controller.abort(new Error('caller stopped'))

      // The caller's abort, not a rate-limit event.
      await aborting
      // One attempt: the abort ended the retry instead of issuing another fetch.
      expect(fetch).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not arm the backoff timer when the caller aborted before the sleep began', async () => {
    // A signal that aborted BEFORE the sleep registers its listener never
    // fires another `abort` event, so the sleep must check `signal.aborted`
    // up front. Here the abort fires synchronously inside the onRateLimit
    // callback, so by the time the sleep starts the signal is already aborted.
    vi.useFakeTimers()
    try {
      const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
      fetch.mockResolvedValue(jsonResponse(429, { error: { message: 'slow down' } }))
      const controller = new AbortController()
      const provider = createProvider({
        apiKey: 'k',
        onRateLimit: () => controller.abort(new Error('caller stopped')),
      })
      const eventsPromise = (async () => {
        const events: unknown[] = []
        for await (const e of provider.chat({
          messages: [{ role: 'user', content: 'h' }],
          signal: controller.signal,
          stream: false,
        })) {
          events.push(e)
        }
        return events
      })()
      const aborting = expect(eventsPromise).rejects.toThrow('caller stopped')
      await vi.advanceTimersByTimeAsync(0)
      // Nothing may be counting down for a signal that has already aborted.
      expect(vi.getTimerCount()).toBe(0)

      await aborting
      expect(fetch).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('drops the backoff abort listener once the backoff timer fires, so a reused caller signal accumulates none', async () => {
    // `{ once: true }` only removes the listener when abort FIRES. A caller
    // that passes one long-lived controller's signal across turns would
    // otherwise keep one dead listener per rate-limited retry forever. The
    // listener must be removed when the timer wins.
    vi.useFakeTimers()
    try {
      const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
      let call = 0
      fetch.mockImplementation(() => {
        call += 1
        if (call === 1) {
          return Promise.resolve(jsonResponse(429, { error: { message: 'slow down' } }))
        }
        return Promise.resolve(jsonResponse(200, { choices: [{ message: { content: 'ok' } }] }))
      })
      const controller = new AbortController()
      const eventsPromise = (async () => {
        const events: unknown[] = []
        for await (const e of createProvider({ apiKey: 'k' }).chat({
          messages: [{ role: 'user', content: 'h' }],
          signal: controller.signal,
          stream: false,
        })) {
          events.push(e)
        }
        return events
      })()
      // Run out the whole backoff (the timer path, not the abort path) and let
      // the retried request finish.
      await vi.runAllTimersAsync()
      await eventsPromise

      expect(fetch).toHaveBeenCalledTimes(2)
      expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('chat() — extraBody and attachments', () => {
  it('merges extraBody as the BASE of the request body — structural fields always win', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(
      jsonResponse(200, { choices: [{ message: { content: 'h' } }], usage: {} }),
    )
    const provider = createProvider({ apiKey: 'k' })
    for await (const _ of provider.chat({
      messages: [{ role: 'user', content: 'h' }],
      stream: false,
      maxTokens: 777,
      endUserId: 'mol_real',
      extraBody: {
        model: 'hijacked-model',
        max_completion_tokens: 1,
        user: 'spoofed-user',
        temperature: 0.3,
        top_p: 0.9,
      },
    })) {
      // drain
    }
    const body = JSON.parse((fetch.mock.calls[0][1] as RequestInit).body as string)
    expect(body.model).toBe('minimax-m4')
    expect(body.max_completion_tokens).toBe(777)
    expect(body.user).toBe('mol_real')
    // The BYO tunables ride through.
    expect(body.temperature).toBe(0.3)
    expect(body.top_p).toBe(0.9)
  })

  it('sends unsupported document/audio/video attachments as visible text placeholders, not silent skips', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(
      jsonResponse(200, { choices: [{ message: { content: 'h' } }], usage: {} }),
    )
    const provider = createProvider({ apiKey: 'k' })
    for await (const _ of provider.chat({
      messages: [
        {
          role: 'user',
          content: [
            { type: 'audio', mediaType: 'audio/wav', data: 'audio-bytes' },
            { type: 'video', mediaType: 'video/mp4', data: 'video-bytes' },
            { type: 'document', mediaType: 'application/pdf', data: 'pdf-bytes' },
            { type: 'text', text: 'review these' },
          ],
        },
      ],
      model: 'minimax-m4',
      stream: false,
    })) {
      // drain
    }
    const body = JSON.parse((fetch.mock.calls[0][1] as RequestInit).body as string)
    expect(body.messages[0].content).toEqual([
      { type: 'text', text: '[Audio attachment (audio/wav) — not supported by this provider]' },
      { type: 'text', text: '[Video attachment (video/mp4) — not supported by this provider]' },
      {
        type: 'text',
        text: '[Document attachment (application/pdf) — not supported by this provider]',
      },
      { type: 'text', text: 'review these' },
    ])
  })
})

describe('chat() — tool-call progress events', () => {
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
})

// ---------------------------------------------------------------------------
// Streaming tool-call coverage — the final `tool_use` events the wire produces
// (independent of the progress events above).
// ---------------------------------------------------------------------------
describe('chat() — streaming tool calls', () => {
  it('aggregates tool_calls arguments split across several chunks into one tool_use', async () => {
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
            choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '1,' } }] } }],
          }),
        'data: ' +
          JSON.stringify({
            choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"b":2}' } }] } }],
          }),
        'data: ' + JSON.stringify({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] }),
        'data: [DONE]',
      ]),
    )
    const provider = createProvider({ apiKey: 'k' })
    const events: unknown[] = []
    for await (const e of provider.chat({ messages: [{ role: 'user', content: 'h' }] })) {
      events.push(e)
    }
    const uses = events.filter((e) => (e as { type: string }).type === 'tool_use')
    expect(uses).toEqual([
      { type: 'tool_use', id: 'call_x', name: 'compute', input: { a: 1, b: 2 } },
    ])
    expect(events.some((e) => (e as { type: string }).type === 'done')).toBe(true)
  })

  it('emits two tool_use events when one turn streams two tool calls', async () => {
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
                      id: 'call_a',
                      function: { name: 'add', arguments: '{"a":1,"b":2}' },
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
                delta: {
                  tool_calls: [
                    {
                      index: 1,
                      id: 'call_b',
                      function: { name: 'multiply', arguments: '{"a":3,"b":4}' },
                    },
                  ],
                },
              },
            ],
          }),
        'data: ' + JSON.stringify({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] }),
        'data: [DONE]',
      ]),
    )
    const provider = createProvider({ apiKey: 'k' })
    const events: unknown[] = []
    for await (const e of provider.chat({ messages: [{ role: 'user', content: 'h' }] })) {
      events.push(e)
    }
    expect(events.filter((e) => (e as { type: string }).type === 'tool_use')).toEqual([
      { type: 'tool_use', id: 'call_a', name: 'add', input: { a: 1, b: 2 } },
      { type: 'tool_use', id: 'call_b', name: 'multiply', input: { a: 3, b: 4 } },
    ])
  })

  it('falls back to empty input when streamed tool arguments are empty or invalid JSON', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(
      sseResponse([
        'data: ' +
          JSON.stringify({
            choices: [
              {
                delta: {
                  tool_calls: [
                    { index: 0, id: 'call_empty', function: { name: 'ping', arguments: '' } },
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
                  tool_calls: [
                    { index: 1, id: 'call_bad', function: { name: 'noop', arguments: 'not-json' } },
                  ],
                },
              },
            ],
          }),
        'data: ' + JSON.stringify({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] }),
        'data: [DONE]',
      ]),
    )
    const provider = createProvider({ apiKey: 'k' })
    const events: unknown[] = []
    for await (const e of provider.chat({ messages: [{ role: 'user', content: 'h' }] })) {
      events.push(e)
    }
    expect(events.filter((e) => (e as { type: string }).type === 'tool_use')).toEqual([
      { type: 'tool_use', id: 'call_empty', name: 'ping', input: {} },
      { type: 'tool_use', id: 'call_bad', name: 'noop', input: {} },
    ])
  })

  it('flushes pending tool calls when the stream ends without a finish_reason', async () => {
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
                      function: { name: 'read_file', arguments: '{"path":"src.ts"}' },
                    },
                  ],
                },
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
    expect(events.filter((e) => (e as { type: string }).type === 'tool_use')).toEqual([
      { type: 'tool_use', id: 'call_x', name: 'read_file', input: { path: 'src.ts' } },
    ])
    expect(events.some((e) => (e as { type: string }).type === 'done')).toBe(true)
  })
})

describe('secret registration', () => {
  it('registers MINIMAX_API_KEY in the @molecule/api-secrets registry', async () => {
    await import('../index.js')
    const { getSecretDefinition } = await import('@molecule/api-secrets')
    expect(getSecretDefinition('MINIMAX_API_KEY')).toBeDefined()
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
