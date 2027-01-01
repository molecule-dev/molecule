vi.mock('@molecule/api-i18n', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  t: vi.fn((_key: string, _values?: unknown, options?: { defaultValue?: string }) => {
    return options?.defaultValue ?? _key
  }),
}))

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

import type { AITool, ChatParams } from '@molecule/api-ai'

import { createProvider } from '../provider.js'

/** Collects all events from the async iterable returned by provider.chat(). */
async function collectEvents(
  iterable: AsyncIterable<unknown>,
): Promise<Array<{ type: string; message?: string; errorKey?: string; [k: string]: unknown }>> {
  const events: Array<{
    type: string
    message?: string
    errorKey?: string
    [k: string]: unknown
  }> = []
  for await (const event of iterable) {
    events.push(event as (typeof events)[number])
  }
  return events
}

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
  it('returns a provider with name "zhipu"', () => {
    expect(createProvider({ apiKey: 'k' }).name).toBe('zhipu')
  })

  it('falls back to ZHIPU_API_KEY env var when no config', () => {
    const prev = process.env.ZHIPU_API_KEY
    process.env.ZHIPU_API_KEY = 'env-key'
    try {
      expect(createProvider().name).toBe('zhipu')
    } finally {
      if (prev === undefined) delete process.env.ZHIPU_API_KEY
      else process.env.ZHIPU_API_KEY = prev
    }
  })

  it('throws naming ZHIPU_API_KEY when no key is configured (config or env)', () => {
    const prev = process.env.ZHIPU_API_KEY
    delete process.env.ZHIPU_API_KEY
    try {
      expect(() => createProvider()).toThrow(/ZHIPU_API_KEY/)
    } finally {
      if (prev === undefined) delete process.env.ZHIPU_API_KEY
      else process.env.ZHIPU_API_KEY = prev
    }
  })
})

describe('chat()', () => {
  it('POSTs to default baseUrl https://api.z.ai/api/paas/v4/chat/completions with Bearer auth', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(
      jsonResponse(200, { choices: [{ message: { content: 'hi' } }], usage: {} }),
    )

    const provider = createProvider({ apiKey: 'zhipu-key' })
    for await (const _ of provider.chat({
      messages: [{ role: 'user', content: 'h' }],
      stream: false,
    })) {
      // drain
    }
    const [url, init] = fetch.mock.calls[0]
    expect(url).toBe('https://api.z.ai/api/paas/v4/chat/completions')
    expect(((init as RequestInit).headers as Record<string, string>).Authorization).toBe(
      'Bearer zhipu-key',
    )
  })

  it('honours ZHIPU_BASE_URL env var', async () => {
    const prev = process.env.ZHIPU_BASE_URL
    process.env.ZHIPU_BASE_URL = 'https://gateway.broker/api/paas'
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
      expect(fetch.mock.calls[0][0]).toBe('https://gateway.broker/api/paas/v4/chat/completions')
    } finally {
      if (prev === undefined) delete process.env.ZHIPU_BASE_URL
      else process.env.ZHIPU_BASE_URL = prev
    }
  })

  it('config.baseUrl takes precedence over ZHIPU_BASE_URL env var', async () => {
    const prev = process.env.ZHIPU_BASE_URL
    process.env.ZHIPU_BASE_URL = 'https://env.broker/api/paas'
    try {
      const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
      fetch.mockResolvedValue(
        jsonResponse(200, { choices: [{ message: { content: 'h' } }], usage: {} }),
      )
      const provider = createProvider({ apiKey: 'k', baseUrl: 'https://config.broker/api/paas' })
      for await (const _ of provider.chat({
        messages: [{ role: 'user', content: 'h' }],
        stream: false,
      })) {
        // drain
      }
      expect(fetch.mock.calls[0][0]).toBe('https://config.broker/api/paas/v4/chat/completions')
    } finally {
      if (prev === undefined) delete process.env.ZHIPU_BASE_URL
      else process.env.ZHIPU_BASE_URL = prev
    }
  })

  it('defaults model to glm-5.4', async () => {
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
    expect(body.model).toBe('glm-5.4')
  })

  it("maps toolChoice 'required' and named-tool forms to tool_choice", async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockImplementation(() =>
      Promise.resolve(jsonResponse(200, { choices: [{ message: { content: 'h' } }], usage: {} })),
    )
    const provider = createProvider({ apiKey: 'k' })
    // A real AITool carries an execute callback; these calls never reach it —
    // the assertions below only read the serialized request body.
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

  it('translates web_search server tool to the Zhipu-native nested schema', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(
      jsonResponse(200, { choices: [{ message: { content: 'h' } }], usage: {} }),
    )
    const provider = createProvider({ apiKey: 'k' })
    for await (const _ of provider.chat({
      messages: [{ role: 'user', content: 'h' }],
      serverTools: [{ type: 'web_search', name: 'web_search' }],
      stream: false,
    })) {
      // drain
    }
    const body = JSON.parse((fetch.mock.calls[0][1] as RequestInit).body as string)
    // The abstract { type, name } marker is a 400 on the Zhipu API
    // ("tools[N].web_search can not be null") — the config must be nested
    // under a key matching the type, and the `name` marker must not leak.
    // Zhipu searches only with `web_search: { enable: true }` (its own
    // documented switch), so a config without `enable` reads as search-OFF:
    // the vendor "succeeds" without ever searching and the caller's request
    // is silently ignored. `search_result: true` is the vendor switch that
    // returns the results array this bond meters from (see the dedicated
    // test below).
    expect(body.tools).toEqual([
      { type: 'web_search', web_search: { enable: true, search_result: true } },
    ])
  })

  it('defaults search_result: true so the vendor returns the results array metering reads', async () => {
    // Verified live 2026-12-06 (glm-5.3-flash on api.z.ai): with only
    // `enable: true` the vendor SEARCHES (the answer cites injected
    // references, prompt_tokens ~3.7k for a one-line prompt) but the response
    // carries NO `web_search` array — so `carriesSearchResults` never fires
    // and the billed search goes unmetered. The vendor documents
    // `search_result: true` as the switch that returns the array; without it
    // the platform pays for searches it cannot see.
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(
      jsonResponse(200, { choices: [{ message: { content: 'h' } }], usage: {} }),
    )
    const provider = createProvider({ apiKey: 'k' })
    for await (const _ of provider.chat({
      messages: [{ role: 'user', content: 'h' }],
      serverTools: [{ type: 'web_search', name: 'web_search' }],
      stream: false,
    })) {
      // drain
    }
    const body = JSON.parse((fetch.mock.calls[0][1] as RequestInit).body as string)
    expect(body.tools).toEqual([
      { type: 'web_search', web_search: { enable: true, search_result: true } },
    ])
  })

  it('honours an explicit search_result: false from the caller', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(
      jsonResponse(200, { choices: [{ message: { content: 'h' } }], usage: {} }),
    )
    const provider = createProvider({ apiKey: 'k' })
    for await (const _ of provider.chat({
      messages: [{ role: 'user', content: 'h' }],
      serverTools: [{ type: 'web_search', name: 'web_search', search_result: false }],
      stream: false,
    })) {
      // drain
    }
    const body = JSON.parse((fetch.mock.calls[0][1] as RequestInit).body as string)
    // A caller that explicitly asked for no returned results is honoured —
    // the default only fills an ABSENT search_result.
    expect(body.tools).toEqual([
      { type: 'web_search', web_search: { enable: true, search_result: false } },
    ])
  })

  it('honours an explicit enable: false from the caller (search requested off stays off)', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(
      jsonResponse(200, { choices: [{ message: { content: 'h' } }], usage: {} }),
    )
    const provider = createProvider({ apiKey: 'k' })
    for await (const _ of provider.chat({
      messages: [{ role: 'user', content: 'h' }],
      serverTools: [{ type: 'web_search', name: 'web_search', enable: false }],
      stream: false,
    })) {
      // drain
    }
    const body = JSON.parse((fetch.mock.calls[0][1] as RequestInit).body as string)
    // A caller that explicitly asked for search-off is honoured — the
    // `enable` default only fills an ABSENT enable. (`search_result: true`
    // rides along harmlessly: with search off the vendor runs no query and
    // returns no results to report.)
    expect(body.tools).toEqual([
      { type: 'web_search', web_search: { enable: false, search_result: true } },
    ])
  })

  it('forwards extra server-tool fields as the nested native config', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(
      jsonResponse(200, { choices: [{ message: { content: 'h' } }], usage: {} }),
    )
    const provider = createProvider({ apiKey: 'k' })
    for await (const _ of provider.chat({
      messages: [{ role: 'user', content: 'h' }],
      serverTools: [{ type: 'web_search', name: 'web_search', search_recency_filter: 'oneYear' }],
      stream: false,
    })) {
      // drain
    }
    const body = JSON.parse((fetch.mock.calls[0][1] as RequestInit).body as string)
    // Extra fields still become the nested config, alongside the defaulted
    // `enable: true` / `search_result: true` that switch the search on and
    // make the vendor return the results array.
    expect(body.tools).toEqual([
      {
        type: 'web_search',
        web_search: { search_recency_filter: 'oneYear', enable: true, search_result: true },
      },
    ])
  })

  it('drops server tools when supportsServerTools is false (open-weights re-host)', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(
      jsonResponse(200, { choices: [{ message: { content: 'h' } }], usage: {} }),
    )
    const provider = createProvider({ apiKey: 'k', supportsServerTools: false })
    for await (const _ of provider.chat({
      messages: [{ role: 'user', content: 'h' }],
      tools: [
        {
          name: 'read_file',
          description: 'Read a file',
          parameters: { type: 'object', properties: {} },
          // Never invoked here — the test asserts the serialized request body.
          execute: async () => ({}),
        },
      ],
      serverTools: [{ type: 'web_search', name: 'web_search' }],
      stream: false,
    })) {
      // drain
    }
    const body = JSON.parse((fetch.mock.calls[0][1] as RequestInit).body as string)
    // Function tools survive; the server tool is dropped (DeepInfra 422s on
    // any web_search entry), so the request as a whole still succeeds.
    expect(body.tools).toHaveLength(1)
    expect(body.tools[0].type).toBe('function')
  })

  it('uses max_completion_tokens (not max_tokens)', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(
      jsonResponse(200, { choices: [{ message: { content: 'h' } }], usage: {} }),
    )
    const provider = createProvider({ apiKey: 'k' })
    for await (const _ of provider.chat({
      messages: [{ role: 'user', content: 'h' }],
      maxTokens: 2048,
      stream: false,
    })) {
      // drain
    }
    const body = JSON.parse((fetch.mock.calls[0][1] as RequestInit).body as string)
    expect(body.max_completion_tokens).toBe(2048)
  })

  it('places system prompt as leading {role:system}', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(
      jsonResponse(200, { choices: [{ message: { content: 'h' } }], usage: {} }),
    )
    const provider = createProvider({ apiKey: 'k' })
    for await (const _ of provider.chat({
      messages: [{ role: 'user', content: 'h' }],
      system: 'tone',
      stream: false,
    })) {
      // drain
    }
    const body = JSON.parse((fetch.mock.calls[0][1] as RequestInit).body as string)
    expect(body.messages[0]).toEqual({ role: 'system', content: 'tone' })
  })

  it('non-streaming emits text + done', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(
      jsonResponse(200, {
        choices: [{ message: { content: 'reply' } }],
        usage: { prompt_tokens: 4, completion_tokens: 2 },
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
      { type: 'text', content: 'reply' },
      { type: 'done', usage: { inputTokens: 4, outputTokens: 2 } },
    ])
  })

  it('streaming parses delta.content', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(
      sseResponse([
        'data: ' + JSON.stringify({ choices: [{ delta: { content: 'A' } }] }),
        'data: ' + JSON.stringify({ choices: [{ delta: { content: 'B' } }] }),
        'data: [DONE]',
      ]),
    )
    const provider = createProvider({ apiKey: 'k' })
    const events: unknown[] = []
    for await (const e of provider.chat({ messages: [{ role: 'user', content: 'h' }] })) {
      events.push(e)
    }
    expect(events.filter((e) => (e as { type: string }).type === 'text')).toEqual([
      { type: 'text', content: 'A' },
      { type: 'text', content: 'B' },
    ])
  })

  it('mid-stream error chunk yields partial text then a real error and NO done', async () => {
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
      ]),
    )
    const provider = createProvider({ apiKey: 'k' })
    const events: Array<{ type: string; content?: string; message?: string; errorKey?: string }> =
      []
    for await (const e of provider.chat({ messages: [{ role: 'user', content: 'h' }] })) {
      events.push(e as (typeof events)[number])
    }

    // Partial content produced before the error is preserved.
    expect(events.filter((e) => e.type === 'text')).toEqual([{ type: 'text', content: 'partial' }])

    // The mid-stream error surfaces as a real error event (not silently dropped).
    const err = events.find((e) => e.type === 'error')
    expect(err).toEqual({
      type: 'error',
      message: 'AI rate limit exceeded. Please try again shortly.',
      errorKey: 'ai.error.apiError',
    })

    // The truncated turn must NOT be reported as a successful completion.
    expect(events.some((e) => e.type === 'done')).toBe(false)
    // The stream stops at the error — it is the last event emitted.
    expect(events[events.length - 1].type).toBe('error')
  })

  it('tool_use with parsed JSON arguments', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(
      jsonResponse(200, {
        choices: [
          {
            message: {
              tool_calls: [{ id: 'c1', function: { name: 'op', arguments: '{"x":7}' } }],
            },
          },
        ],
        usage: {},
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
    expect(events.find((e) => (e as { type: string }).type === 'tool_use')).toEqual({
      type: 'tool_use',
      id: 'c1',
      name: 'op',
      input: { x: 7 },
    })
  })

  it('401 → "configuration error" without leaking upstream API key', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(
      jsonResponse(401, { error: { message: 'Auth failed for zhipu-secret-7777' } }),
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
    expect(err.message).not.toContain('zhipu-secret-7777')
  })

  it('400 + context-length detail → "Conversation too long" message', async () => {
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
    'HTTP %i (retired/unknown model or invalid entity) → distinct non-retryable invalid-request message',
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
            error: { code: '1302', message: '您当前使用该接口的并发数过高' },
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
        upstreamError: { type: '1302', message: expect.any(String) },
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

  it('fails an exhausted balance at once under the default budget and reports why', async () => {
    // Zhipu documents code 1113 with HTTP 429 as "Insufficient balance or no
    // resource package. Please recharge." (docs.z.ai/api-reference/api-code) —
    // a balance that cannot recover by waiting never spends the retry budget.
    vi.useFakeTimers()
    try {
      const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
      fetch.mockImplementation(() =>
        Promise.resolve(
          jsonResponse(429, {
            error: { code: '1113', message: '余额不足或没有可用资源' },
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
      // ONE POST: an exhausted balance does not recover by waiting.
      expect(fetch).toHaveBeenCalledTimes(1)
      expect(rateLimits).toEqual([
        expect.objectContaining({
          status: 429,
          willRetry: false,
          upstreamError: { type: '1113', message: expect.any(String) },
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

  it.each(['1308', '1310', '1316', '1317', '1318', '1319', '1320', '1321'])(
    'fails the documented exhausted usage quota %s at once and reports it',
    async (code) => {
      // Zhipu distinguishes these usage/balance/spend quotas from ordinary
      // 1302 rate limits on the same HTTP 429 status.
      vi.useFakeTimers()
      try {
        const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
        fetch.mockImplementation(() =>
          Promise.resolve(
            jsonResponse(429, {
              error: { code, message: 'The documented usage quota is exhausted.' },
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
    },
  )

  it('does not apply a 429-only balance classification to a 503 response', async () => {
    vi.useFakeTimers()
    try {
      const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
      fetch
        .mockResolvedValueOnce(
          jsonResponse(503, {
            error: { code: '1113', message: 'Unexpected proxy body.' },
          }),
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
          messages: [{ role: 'user', content: 'h' }],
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
})

describe('chat() — system-role message delivery', () => {
  async function messagesBody(params: {
    messages: ChatParams['messages']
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

describe('secret registration', () => {
  it('registers ZHIPU_API_KEY in the @molecule/api-secrets registry', async () => {
    await import('../index.js')
    const { getSecretDefinition } = await import('@molecule/api-secrets')
    expect(getSecretDefinition('ZHIPU_API_KEY')).toBeDefined()
  })
})

describe('web search metering', () => {
  const drain = async (
    provider: ReturnType<typeof createProvider>,
    stream: boolean,
  ): Promise<Array<{ type: string; usage?: Record<string, unknown> }>> => {
    const events: Array<{ type: string; usage?: Record<string, unknown> }> = []
    for await (const e of provider.chat({ messages: [{ role: 'user', content: 'q' }], stream })) {
      events.push(e as { type: string; usage?: Record<string, unknown> })
    }
    return events
  }

  it('reports one billed search when a response carries web_search results', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(
      jsonResponse(200, {
        choices: [{ message: { content: 'found' } }],
        web_search: [{ title: 'a' }, { title: 'b' }],
        usage: { prompt_tokens: 4000, completion_tokens: 10 },
      }),
    )
    const events = await drain(createProvider({ apiKey: 'k' }), false)
    expect(events.at(-1)).toMatchObject({ type: 'done', usage: { webSearchRequests: 1 } })
  })

  it('reports no search when the response carries no results', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(
      jsonResponse(200, {
        choices: [{ message: { content: 'hi' } }],
        usage: { prompt_tokens: 20, completion_tokens: 2 },
      }),
    )
    const events = await drain(createProvider({ apiKey: 'k' }), false)
    expect(events.at(-1)?.usage).not.toHaveProperty('webSearchRequests')
  })

  it('reports one billed search when a stream chunk carries web_search results', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(
      sseResponse([
        `data: ${JSON.stringify({ web_search: [{ title: 'a' }], choices: [{ delta: { content: 'x' } }] })}`,
        `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 4000, completion_tokens: 3 } })}`,
        'data: [DONE]',
      ]),
    )
    const events = await drain(createProvider({ apiKey: 'k' }), true)
    expect(events.at(-1)).toMatchObject({ type: 'done', usage: { webSearchRequests: 1 } })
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
// Transport robustness — the Anthropic bond's failure contract, on this wire
// ---------------------------------------------------------------------------
// Every failure phase of chat() answers with the sanitized error event
// ({ type: 'error', errorKey: 'ai.error.apiError' }) instead of letting a raw
// TypeError/SyntaxError/TimeoutError escape the generator — the one exception
// being the CALLER's own abort, which is rethrown in every phase.

describe('chat() — transport robustness', () => {
  const provider = createProvider({ apiKey: 'k' })

  afterEach(() => {
    mockLogger.error.mockClear()
    mockLogger.warn.mockClear()
  })

  it('yields the sanitized error event when the request fails before any response arrives', async () => {
    // A transport failure BEFORE the headers — DNS, TLS, ECONNREFUSED, a proxy
    // cut — rejects `fetch` itself. Every other failure of chat() answers with
    // the sanitized event (HTTP errors, a mid-stream body death, a non-JSON 2xx
    // body); the raw `TypeError: fetch failed` must not escape the generator.
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockRejectedValue(new TypeError('fetch failed'))

    const events = await collectEvents(
      provider.chat({ messages: [{ role: 'user', content: 'h' }] }),
    )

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

  it('types the provider DEFAULT timeout firing before the response as the sanitized error event', async () => {
    // The bond's own 5-minute AbortSignal.timeout (no caller signal passed)
    // firing while awaiting the response headers is a deadline, not a caller
    // cancellation — it must answer with the error event, never a raw
    // TimeoutError.
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockRejectedValue(
      new DOMException('The operation was aborted due to timeout', 'TimeoutError'),
    )

    const events = await collectEvents(
      provider.chat({ messages: [{ role: 'user', content: 'h' }] }),
    )

    expect(events.find((e) => e.type === 'error')).toMatchObject({
      type: 'error',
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

    await expect(
      collectEvents(
        provider.chat({ messages: [{ role: 'user', content: 'h' }], signal: controller.signal }),
      ),
    ).rejects.toThrow(/aborted/)
  })

  it('a 2xx body that is not JSON (stream:false) yields an error event, not a thrown SyntaxError', async () => {
    // The non-streaming path parses the success body: a proxy/WAF interstitial
    // on a 200 must yield the error event like every other failure, not throw
    // a raw SyntaxError out of the generator.
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(new Response('<html>proxy interstitial</html>', { status: 200 }))

    const events = await collectEvents(
      provider.chat({ messages: [{ role: 'user', content: 'h' }], stream: false }),
    )

    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      type: 'error',
      message: 'AI service error. Please try again.',
      errorKey: 'ai.error.apiError',
    })
  })

  it('a body that dies MID-STREAM yields the error event instead of a raw TypeError escaping the generator', async () => {
    // A connection reset / proxy cut after the 200 OK rejects reader.read().
    // The HTTP-level and SSE-error paths both answer with the sanitized error
    // event; a mid-stream body death must not be the one failure that throws
    // raw out of chat().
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

    const events = await collectEvents(
      provider.chat({ messages: [{ role: 'user', content: 'h' }] }),
    )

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

    const events = await collectEvents(
      provider.chat({ messages: [{ role: 'user', content: 'h' }] }),
    )

    expect(events.find((e) => e.type === 'error')).toMatchObject({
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
          releaseLock: () => {},
        }),
      },
    })

    await expect(
      collectEvents(
        provider.chat({ messages: [{ role: 'user', content: 'h' }], signal: controller.signal }),
      ),
    ).rejects.toThrow()
  })

  it('CANCELS the response body when a mid-stream error event stops the stream early', async () => {
    // The generator returns at the SSE error event while the body still has
    // unread stream behind it. A live-but-unread body holds its connection out
    // of the pool until GC reclaims it — every truncated turn would strand one
    // socket. Cancel runs on EVERY early exit of the streaming reader, before
    // the lock is released.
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

    const events = await collectEvents(
      provider.chat({ messages: [{ role: 'user', content: 'h' }] }),
    )

    expect(events.find((e) => e.type === 'error')).toBeDefined()
    // The unread remainder of the body was released, then the lock dropped.
    expect(cancel).toHaveBeenCalledTimes(1)
    expect(releaseLock).toHaveBeenCalledTimes(1)
    expect(events.some((e) => e.type === 'done')).toBe(false)
  })
})

describe('chat() — retry backoff and rejected-body reads', () => {
  const provider = createProvider({ apiKey: 'k' })
  const minimalParams = { messages: [{ role: 'user' as const, content: 'h' }] }

  afterEach(() => {
    mockLogger.error.mockClear()
    mockLogger.warn.mockClear()
  })

  it("rethrows the CALLER's abort during the backoff sleep, without reporting the discarded 429", async () => {
    // Breaking out of the backoff into the error path answers a CANCELLED
    // request with the discarded 429's message ("AI rate limit exceeded.
    // Please try again shortly.") — a user who pressed Stop sees a rate-limit
    // error and the caller's abort handling never fires. The caller's abort is
    // rethrown, exactly as it is in the pre-response and mid-stream phases.
    vi.useFakeTimers()
    try {
      const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
      fetch.mockImplementationOnce(async () => new Response('rate limited', { status: 429 }))
      fetch.mockImplementation(async () => {
        throw new Error('no retry fetch may follow the abort')
      })
      const controller = new AbortController()

      const eventsPromise = collectEvents(
        provider.chat({ ...minimalParams, signal: controller.signal }),
      )
      // The assertion is attached BEFORE the abort: the rejection lands during
      // the timer advance below, and an unwatched rejection is reported as an
      // unhandled error even though the test then passes.
      const aborting = expect(eventsPromise).rejects.toThrow(/aborted/i)
      // Let the provider take the 429, read its body and enter the backoff
      // sleep, then abort the way a caller that gave up would.
      await vi.advanceTimersByTimeAsync(0)
      controller.abort()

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
      const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
      fetch.mockImplementationOnce(async () => new Response('rate limited', { status: 429 }))
      fetch.mockImplementation(async () => {
        throw new Error('no retry fetch may follow the abort')
      })
      const controller = new AbortController()

      const eventsPromise = collectEvents(
        provider.chat({ ...minimalParams, signal: controller.signal }),
      )
      const aborting = expect(eventsPromise).rejects.toThrow('the user pressed Stop')
      await vi.advanceTimersByTimeAsync(0)
      controller.abort(new Error('the user pressed Stop'))

      await aborting
    } finally {
      vi.useRealTimers()
    }
  })

  it('drops the backoff abort listener once the backoff timer fires, so a reused caller signal accumulates none', async () => {
    // The backoff sleep registered its abort listener with `{ once: true }` —
    // which only removes the listener when abort FIRES. A caller that passes
    // one long-lived controller's signal across turns kept one dead listener
    // per rate-limited retry forever, all firing on the controller's eventual
    // abort. The listener must be removed when the timer wins.
    vi.useFakeTimers()
    try {
      const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
      let call = 0
      fetch.mockImplementation(() => {
        call += 1
        if (call === 1) {
          return Promise.resolve(jsonResponse(429, { error: { message: 'slow down' } }))
        }
        return Promise.resolve({
          ok: true,
          status: 200,
          headers: new Headers(),
          body: {
            getReader: () => ({
              read: vi.fn().mockResolvedValue({ done: true, value: undefined }),
              releaseLock: vi.fn(),
            }),
          },
        })
      })
      const controller = new AbortController()

      const eventsPromise = collectEvents(
        provider.chat({ ...minimalParams, signal: controller.signal }),
      )
      // Run out the whole backoff (the timer path, not the abort path) and let
      // the retried request finish.
      await vi.advanceTimersByTimeAsync(60_000)
      const events = await eventsPromise

      expect(fetch).toHaveBeenCalledTimes(2)
      expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0)
      expect(events.some((e) => e.type === 'done')).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not arm the backoff timer when the caller aborted before the sleep began', async () => {
    // A signal that aborted BEFORE the sleep registers its listener never
    // fires another `abort` event, so the sleep must check `signal.aborted`
    // up front instead of waiting for an event that cannot come. Here the
    // abort lands between the 429 arriving and the sleep (the host's
    // onRateLimit hook fires it), so by the time the sleep starts the signal
    // is already aborted — with the timer armed anyway, the caller waits out
    // the whole backoff before anything happens.
    vi.useFakeTimers()
    try {
      const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
      fetch.mockImplementationOnce(async () => new Response('rate limited', { status: 429 }))
      fetch.mockImplementation(async () => {
        throw new Error('no retry fetch may follow the abort')
      })
      const controller = new AbortController()
      const observed = createProvider({
        apiKey: 'k',
        onRateLimit: () => {
          controller.abort(new Error('the user pressed Stop'))
        },
      })

      const eventsPromise = collectEvents(
        observed.chat({ ...minimalParams, signal: controller.signal }),
      )
      const aborting = expect(eventsPromise).rejects.toThrow('the user pressed Stop')
      await vi.advanceTimersByTimeAsync(0)
      // Nothing may be counting down for a signal that has already aborted.
      expect(vi.getTimerCount()).toBe(0)

      await aborting
      expect(fetch).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it.each([true, false])(
    'reads a rejected body only once and reports the deadline cause when stream=%s',
    async (stream) => {
      // The BOND's own timeout (an AbortSignal.timeout the bond created, not
      // the caller's) firing mid-read of a rejected body is a deadline, not a
      // cancellation: it must not throw out of the generator, the body must
      // not be read twice, and the retry policy goes on (the status is already
      // known; an unreadable detail only downgrades the message).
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
        const eventsPromise = collectEvents(provider.chat({ ...minimalParams, stream }))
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
        expect(mockLogger.error).toHaveBeenCalledWith(
          'Zhipu API error',
          expect.objectContaining({
            status: 429,
            detail: expect.stringMatching(/HTTP 429.*TimeoutError.*deadline-review-marker/),
          }),
        )
      } finally {
        timeoutSpy.mockRestore()
      }
    },
  )
})

describe('chat() — extraBody', () => {
  it('merges extraBody as the request-body BASE — its tunables land and structural fields still win', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(
      jsonResponse(200, { choices: [{ message: { content: 'h' } }], usage: {} }),
    )
    const provider = createProvider({ apiKey: 'k' })
    for await (const _ of provider.chat({
      messages: [{ role: 'user', content: 'h' }],
      extraBody: { top_p: 0.9, model: 'caller-model', stream: false, max_completion_tokens: 1 },
    })) {
      // drain
    }
    const body = JSON.parse((fetch.mock.calls[0][1] as RequestInit).body as string)
    // The caller's tunable rides through…
    expect(body.top_p).toBe(0.9)
    // …but the bond's own structural fields are applied AFTER and cannot be
    // broken by an extraBody override.
    expect(body.model).toBe('glm-5.4')
    expect(body.stream).toBe(true)
    expect(body.max_completion_tokens).toBe(4096)
  })
})

describe('chat() — attachment placeholders', () => {
  it('document, audio and video blocks become visible text placeholders the model can see', async () => {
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
            { type: 'document', mediaType: 'application/pdf', data: 'RAWPDFBYTES' },
            { type: 'audio', mediaType: 'audio/wav', data: 'RAWAUDIOBYTES' },
            { type: 'video', mediaType: 'video/mp4', data: 'RAWVIDEOBYTES' },
          ],
        },
      ],
      stream: false,
    })) {
      // drain
    }
    const body = JSON.parse((fetch.mock.calls[0][1] as RequestInit).body as string)
    const parts = body.messages[0].content as Array<{ type: string; text: string }>
    // Each unsupportable attachment becomes a text part the model actually
    // sees — never a silent skip.
    expect(parts).toHaveLength(3)
    expect(parts.every((p) => p.type === 'text')).toBe(true)
    expect(parts[0].text).toBe(
      '[Document attachment (application/pdf) — not supported by this provider]',
    )
    expect(parts[1].text).toBe('[Audio attachment (audio/wav) — not supported by this provider]')
    expect(parts[2].text).toBe('[Video attachment (video/mp4) — not supported by this provider]')
    // The raw payloads must not ride along in a form the provider would try to
    // parse.
    const serialized = JSON.stringify(body)
    expect(serialized).not.toContain('RAWPDFBYTES')
    expect(serialized).not.toContain('RAWAUDIOBYTES')
    expect(serialized).not.toContain('RAWVIDEOBYTES')
  })
})

describe('chat() — tool-call streaming', () => {
  const provider = createProvider({ apiKey: 'k' })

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

    const events: Array<{ type: string; id?: string; name?: string; chars?: number }> = []
    for await (const e of provider.chat({ messages: [{ role: 'user', content: 'h' }] })) {
      events.push(e as (typeof events)[number])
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

  it('aggregates tool-call arguments split across several chunks', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(
      sseResponse([
        'data: ' +
          JSON.stringify({
            choices: [
              {
                delta: {
                  tool_calls: [
                    { index: 0, id: 'call_1', function: { name: 'edit', arguments: '{"file":' } },
                  ],
                },
              },
            ],
          }),
        'data: ' +
          JSON.stringify({
            choices: [
              { delta: { tool_calls: [{ index: 0, function: { arguments: '"a.ts",' } }] } },
            ],
          }),
        'data: ' +
          JSON.stringify({
            choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"x":1}' } }] } }],
          }),
        'data: ' + JSON.stringify({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] }),
        'data: [DONE]',
      ]),
    )

    const events = await collectEvents(
      provider.chat({ messages: [{ role: 'user', content: 'h' }] }),
    )

    expect(events.find((e) => e.type === 'tool_use')).toMatchObject({
      type: 'tool_use',
      id: 'call_1',
      name: 'edit',
      input: { file: 'a.ts', x: 1 },
    })
  })

  it('emits two tool calls in one turn', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(
      sseResponse([
        'data: ' +
          JSON.stringify({
            choices: [
              {
                delta: {
                  tool_calls: [
                    { index: 0, id: 'call_a', function: { name: 'one', arguments: '{"a":1}' } },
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
                    { index: 1, id: 'call_b', function: { name: 'two', arguments: '{"b":2}' } },
                  ],
                },
                finish_reason: 'tool_calls',
              },
            ],
          }),
        'data: [DONE]',
      ]),
    )

    const events = await collectEvents(
      provider.chat({ messages: [{ role: 'user', content: 'h' }] }),
    )
    const toolUses = events.filter((e) => e.type === 'tool_use')

    expect(toolUses).toEqual([
      { type: 'tool_use', id: 'call_a', name: 'one', input: { a: 1 } },
      { type: 'tool_use', id: 'call_b', name: 'two', input: { b: 2 } },
    ])
  })

  it('falls back to empty input for streamed tool calls whose arguments are empty or invalid JSON', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(
      sseResponse([
        'data: ' +
          JSON.stringify({
            choices: [
              {
                delta: {
                  tool_calls: [{ index: 0, id: 'call_empty', function: { name: 'ping' } }],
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
                    { index: 1, id: 'call_bad', function: { name: 'write', arguments: '{oops' } },
                  ],
                },
              },
            ],
          }),
        'data: ' + JSON.stringify({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] }),
        'data: [DONE]',
      ]),
    )

    const events = await collectEvents(
      provider.chat({ messages: [{ role: 'user', content: 'h' }] }),
    )
    const toolUses = events.filter((e) => e.type === 'tool_use')

    // Both calls are still forwarded — unparseable arguments degrade to an
    // empty input object so the executor can handle the bad input.
    expect(toolUses).toEqual([
      { type: 'tool_use', id: 'call_empty', name: 'ping', input: {} },
      { type: 'tool_use', id: 'call_bad', name: 'write', input: {} },
    ])
  })

  it('flushes a pending tool call at end of stream when no finish_reason arrives', async () => {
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
                      id: 'call_late',
                      function: { name: 'read', arguments: '{"path":"a.ts"}' },
                    },
                  ],
                },
              },
            ],
          }),
        'data: [DONE]',
      ]),
    )

    const events = await collectEvents(
      provider.chat({ messages: [{ role: 'user', content: 'h' }] }),
    )

    // The safety net emits the still-pending call after EOF, then the done.
    expect(events.find((e) => e.type === 'tool_use')).toMatchObject({
      type: 'tool_use',
      id: 'call_late',
      name: 'read',
      input: { path: 'a.ts' },
    })
    expect(events[events.length - 1].type).toBe('done')
  })
})
