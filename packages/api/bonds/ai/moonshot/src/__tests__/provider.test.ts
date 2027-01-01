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
  it('returns a provider with name "moonshot"', () => {
    const provider = createProvider({ apiKey: 'k' })
    expect(provider.name).toBe('moonshot')
  })

  it('falls back to MOONSHOT_API_KEY env var when no config', () => {
    const prev = process.env.MOONSHOT_API_KEY
    process.env.MOONSHOT_API_KEY = 'env-key'
    try {
      expect(createProvider().name).toBe('moonshot')
    } finally {
      if (prev === undefined) delete process.env.MOONSHOT_API_KEY
      else process.env.MOONSHOT_API_KEY = prev
    }
  })

  it('throws naming MOONSHOT_API_KEY when no key is configured (config or env)', () => {
    const prev = process.env.MOONSHOT_API_KEY
    delete process.env.MOONSHOT_API_KEY
    try {
      expect(() => createProvider()).toThrow(/MOONSHOT_API_KEY/)
    } finally {
      if (prev === undefined) delete process.env.MOONSHOT_API_KEY
      else process.env.MOONSHOT_API_KEY = prev
    }
  })
})

describe('chat() — request shape', () => {
  it('applies family thinking rules by CANONICAL id on re-hosts (k3 keeps reasoning_effort, never thinking:disabled)', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockImplementation(() =>
      Promise.resolve(jsonResponse(200, { choices: [{ message: { content: 'hi' } }], usage: {} })),
    )
    const provider = createProvider({
      apiKey: 'k',
      modelMap: { 'kimi-k3': 'moonshotai/Kimi-K3', 'kimi-k2.7-code': 'moonshotai/Kimi-K2.7-Code' },
    })
    for await (const _ of provider.chat({
      messages: [{ role: 'user', content: 'h' }],
      model: 'kimi-k3',
      thinking: { type: 'enabled', budgetTokens: 0, effort: 'high' },
      stream: false,
    })) {
      // drain
    }
    const k3Body = JSON.parse((fetch.mock.calls[0][1] as RequestInit).body as string)
    expect(k3Body.model).toBe('moonshotai/Kimi-K3')
    expect(k3Body.reasoning_effort).toBe('high')
    // Gating on the MAPPED id sent `thinking: {type:"disabled"}` to a
    // forced-thinking model on every US turn — a param the native API rejects.
    expect(k3Body.thinking).toBeUndefined()

    for await (const _ of provider.chat({
      messages: [{ role: 'user', content: 'h' }],
      model: 'kimi-k2.7-code',
      stream: false,
    })) {
      // drain
    }
    const k27Body = JSON.parse((fetch.mock.calls[1][1] as RequestInit).body as string)
    expect(k27Body.thinking).toBeUndefined()
    expect(k27Body.reasoning_effort).toBeUndefined()
  })

  it("maps toolChoice 'required' and named-tool forms to tool_choice", async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockImplementation(() =>
      Promise.resolve(jsonResponse(200, { choices: [{ message: { content: 'hi' } }], usage: {} })),
    )
    const provider = createProvider({ apiKey: 'k' })
    const tools = [
      {
        name: 'ask_user',
        description: 'Ask',
        parameters: { type: 'object', properties: {} },
        execute: async () => ({}), // stub: fetch is mocked, never invoked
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

  it('POSTs to default baseUrl https://api.moonshot.ai/v1/chat/completions with Bearer auth', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(
      jsonResponse(200, { choices: [{ message: { content: 'hi' } }], usage: {} }),
    )

    const provider = createProvider({ apiKey: 'kimi-key' })
    for await (const _ of provider.chat({
      messages: [{ role: 'user', content: 'h' }],
      stream: false,
    })) {
      // drain
    }
    const [url, init] = fetch.mock.calls[0]
    expect(url).toBe('https://api.moonshot.ai/v1/chat/completions')
    expect(((init as RequestInit).headers as Record<string, string>).Authorization).toBe(
      'Bearer kimi-key',
    )
  })

  it('honours config.baseUrl override', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(
      jsonResponse(200, { choices: [{ message: { content: 'h' } }], usage: {} }),
    )
    const provider = createProvider({ apiKey: 'k', baseUrl: 'https://proxy.test' })
    for await (const _ of provider.chat({
      messages: [{ role: 'user', content: 'h' }],
      stream: false,
    })) {
      // drain
    }
    expect(fetch.mock.calls[0][0]).toBe('https://proxy.test/v1/chat/completions')
  })

  it('honours MOONSHOT_BASE_URL env var', async () => {
    const prev = process.env.MOONSHOT_BASE_URL
    process.env.MOONSHOT_BASE_URL = 'https://gateway.broker'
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
      if (prev === undefined) delete process.env.MOONSHOT_BASE_URL
      else process.env.MOONSHOT_BASE_URL = prev
    }
  })

  it('config.baseUrl takes precedence over MOONSHOT_BASE_URL env var', async () => {
    const prev = process.env.MOONSHOT_BASE_URL
    process.env.MOONSHOT_BASE_URL = 'https://env.broker'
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
      if (prev === undefined) delete process.env.MOONSHOT_BASE_URL
      else process.env.MOONSHOT_BASE_URL = prev
    }
  })

  it('defaults model to kimi-k3.1-pro-highspeed', async () => {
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
    expect(body.model).toBe('kimi-k3.1-pro-highspeed')
  })

  it('uses max_completion_tokens (not max_tokens)', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(
      jsonResponse(200, { choices: [{ message: { content: 'h' } }], usage: {} }),
    )
    const provider = createProvider({ apiKey: 'k' })
    for await (const _ of provider.chat({
      messages: [{ role: 'user', content: 'h' }],
      maxTokens: 999,
      stream: false,
    })) {
      // drain
    }
    const body = JSON.parse((fetch.mock.calls[0][1] as RequestInit).body as string)
    expect(body.max_completion_tokens).toBe(999)
    expect(body.max_tokens).toBeUndefined()
  })

  it('kimi-k3: sends reasoning_effort, never the K2.x thinking param', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(
      jsonResponse(200, { choices: [{ message: { content: 'h' } }], usage: {} }),
    )
    const provider = createProvider({ apiKey: 'k' })
    for await (const _ of provider.chat({
      messages: [{ role: 'user', content: 'h' }],
      model: 'kimi-k3',
      stream: false,
      thinking: { type: 'enabled', budgetTokens: 8000, effort: 'high' },
    })) {
      // drain
    }
    const body = JSON.parse((fetch.mock.calls[0][1] as RequestInit).body as string)
    expect(body.reasoning_effort).toBe('high')
    expect(body.thinking).toBeUndefined()
  })

  it('kimi-k3 without a resolved effort: omits both knobs (upstream default max applies)', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(
      jsonResponse(200, { choices: [{ message: { content: 'h' } }], usage: {} }),
    )
    const provider = createProvider({ apiKey: 'k' })
    for await (const _ of provider.chat({
      messages: [{ role: 'user', content: 'h' }],
      model: 'kimi-k3',
      stream: false,
    })) {
      // drain
    }
    const body = JSON.parse((fetch.mock.calls[0][1] as RequestInit).body as string)
    expect(body.reasoning_effort).toBeUndefined()
    expect(body.thinking).toBeUndefined()
  })

  it('sends only the effort levels each K3 model documents', async () => {
    // kimi-k3.2-flash adds medium and xhigh to the three levels of the other
    // K3 ids. The endpoint answers an undocumented level with HTTP 200 and
    // ignores it (live 2026-12-28), so sending one there would run the turn at
    // the upstream default, max, instead of leaving the choice to the caller.
    const cases: Array<[model: string, effort: string, sent: string | undefined]> = [
      ['kimi-k3.2-flash', 'low', 'low'],
      ['kimi-k3.2-flash', 'medium', 'medium'],
      ['kimi-k3.2-flash', 'high', 'high'],
      ['kimi-k3.2-flash', 'xhigh', 'xhigh'],
      ['kimi-k3.2-flash', 'max', 'max'],
      ['kimi-k3.1-pro', 'medium', undefined],
      ['kimi-k3.1-pro-highspeed', 'xhigh', undefined],
      ['kimi-k3', 'medium', undefined],
      ['kimi-k3', 'xhigh', undefined],
    ]
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(
      jsonResponse(200, { choices: [{ message: { content: 'h' } }], usage: {} }),
    )
    const provider = createProvider({ apiKey: 'k' })
    for (const [model, effort, sent] of cases) {
      fetch.mockClear()
      for await (const _ of provider.chat({
        messages: [{ role: 'user', content: 'h' }],
        model,
        stream: false,
        thinking: { type: 'enabled', budgetTokens: 8000, effort },
      })) {
        // drain
      }
      const body = JSON.parse((fetch.mock.calls[0][1] as RequestInit).body as string)
      expect(body.reasoning_effort, `${model} ${effort}`).toBe(sent)
      expect(body.thinking, `${model} ${effort}`).toBeUndefined()
    }
  })

  it('reads the effort levels from the CATALOG id, not a re-host alias', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(
      jsonResponse(200, { choices: [{ message: { content: 'h' } }], usage: {} }),
    )
    const provider = createProvider({ apiKey: 'k', modelMap: { 'kimi-k3.2-flash': 'k32-alias' } })
    for await (const _ of provider.chat({
      messages: [{ role: 'user', content: 'h' }],
      model: 'kimi-k3.2-flash',
      stream: false,
      thinking: { type: 'enabled', budgetTokens: 8000, effort: 'xhigh' },
    })) {
      // drain
    }
    const body = JSON.parse((fetch.mock.calls[0][1] as RequestInit).body as string)
    expect(body.model).toBe('k32-alias')
    expect(body.reasoning_effort).toBe('xhigh')
  })

  it('kimi-k2.7-code: sends neither thinking nor reasoning_effort (forced thinking, no knob)', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(
      jsonResponse(200, { choices: [{ message: { content: 'h' } }], usage: {} }),
    )
    const provider = createProvider({ apiKey: 'k' })
    for await (const _ of provider.chat({
      messages: [{ role: 'user', content: 'h' }],
      model: 'kimi-k2.7-code',
      stream: false,
    })) {
      // drain
    }
    const body = JSON.parse((fetch.mock.calls[0][1] as RequestInit).body as string)
    expect(body.reasoning_effort).toBeUndefined()
    expect(body.thinking).toBeUndefined()
  })

  it('replays ChatMessage.reasoning as reasoning_content on assistant tool-call turns', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(
      jsonResponse(200, { choices: [{ message: { content: 'h' } }], usage: {} }),
    )
    const provider = createProvider({ apiKey: 'k' })
    for await (const _ of provider.chat({
      messages: [
        { role: 'user', content: 'add 1+2' },
        {
          role: 'assistant',
          reasoning: 'I should call the add tool.',
          content: [{ type: 'tool_use', id: 'c1', name: 'add', input: { a: 1, b: 2 } }],
        },
        {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'c1', content: '3' }],
        },
      ],
      model: 'kimi-k3',
      stream: false,
    })) {
      // drain
    }
    const body = JSON.parse((fetch.mock.calls[0][1] as RequestInit).body as string)
    const assistant = (body.messages as Array<Record<string, unknown>>).find(
      (m) => m.role === 'assistant',
    )
    expect(assistant?.reasoning_content).toBe('I should call the add tool.')
    // And plain assistant messages with reasoning carry it too.
    expect(
      (body.messages as Array<Record<string, unknown>>).filter((m) => m.role === 'tool').length,
    ).toBe(1)
  })

  it('omits a nonstring legacy reasoning value on assistant tool calls', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(
      jsonResponse(200, { choices: [{ message: { content: 'h' } }], usage: {} }),
    )
    const provider = createProvider({ apiKey: 'key' })
    const assistant = {
      role: 'assistant' as const,
      _reasoning: { bad: true },
      content: [{ type: 'tool_use' as const, id: 'c1', name: 'add', input: {} }],
    }
    for await (const _ of provider.chat({
      messages: [assistant],
      model: 'kimi-k3',
      stream: false,
    })) {
      // Consume the provider output before examining the SDK request.
    }
    const init = fetch.mock.calls[0][1] as RequestInit
    const body = JSON.parse(String(init.body))
    expect(body.messages).toContainEqual(
      expect.objectContaining({
        role: 'assistant',
        reasoning_content: '',
      }),
    )
  })

  it('places system prompt as leading {role:system}', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(
      jsonResponse(200, { choices: [{ message: { content: 'ok' } }], usage: {} }),
    )
    const provider = createProvider({ apiKey: 'k' })
    for await (const _ of provider.chat({
      messages: [{ role: 'user', content: 'h' }],
      system: 'be brief',
      stream: false,
    })) {
      // drain
    }
    const body = JSON.parse((fetch.mock.calls[0][1] as RequestInit).body as string)
    expect(body.messages[0]).toEqual({ role: 'system', content: 'be brief' })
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

  it('formats tools as {type:function, function:{...}}', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(
      jsonResponse(200, { choices: [{ message: { content: 'h' } }], usage: {} }),
    )
    const provider = createProvider({ apiKey: 'k' })
    for await (const _ of provider.chat({
      messages: [{ role: 'user', content: 'h' }],
      stream: false,
      // execute is a stub: fetch is mocked, so no tool call ever runs.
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
    expect(body.tools).toEqual([
      {
        type: 'function',
        function: { name: 'add', description: 'sum', parameters: { type: 'object' } },
      },
    ])
  })

  // These pin a K2.x model explicitly: the env-var path only applies to the
  // K2.x family — the default model is now kimi-k3.1-pro-highspeed, whose
  // depth rides params.thinking.effort and deliberately ignores
  // KIMI_REASONING_EFFORT.
  describe('KIMI_REASONING_EFFORT env-var paths (when no thinking specified)', () => {
    const original = process.env.KIMI_REASONING_EFFORT
    afterEach(() => {
      if (original === undefined) delete process.env.KIMI_REASONING_EFFORT
      else process.env.KIMI_REASONING_EFFORT = original
    })

    it('defaults to "disabled" → no reasoning_effort, no temperature', async () => {
      delete process.env.KIMI_REASONING_EFFORT
      const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
      fetch.mockResolvedValue(
        jsonResponse(200, { choices: [{ message: { content: 'h' } }], usage: {} }),
      )
      const provider = createProvider({ apiKey: 'k' })
      for await (const _ of provider.chat({
        model: 'kimi-k2.6',
        messages: [{ role: 'user', content: 'h' }],
        stream: false,
      })) {
        // drain
      }
      const body = JSON.parse((fetch.mock.calls[0][1] as RequestInit).body as string)
      expect(body.reasoning_effort).toBeUndefined()
    })

    it('"high" → sets reasoning_effort: high', async () => {
      process.env.KIMI_REASONING_EFFORT = 'high'
      const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
      fetch.mockResolvedValue(
        jsonResponse(200, { choices: [{ message: { content: 'h' } }], usage: {} }),
      )
      const provider = createProvider({ apiKey: 'k' })
      for await (const _ of provider.chat({
        model: 'kimi-k2.6',
        messages: [{ role: 'user', content: 'h' }],
        stream: false,
      })) {
        // drain
      }
      const body = JSON.parse((fetch.mock.calls[0][1] as RequestInit).body as string)
      expect(body.reasoning_effort).toBe('high')
    })

    it('case-insensitive ("HIGH" works)', async () => {
      process.env.KIMI_REASONING_EFFORT = 'HIGH'
      const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
      fetch.mockResolvedValue(
        jsonResponse(200, { choices: [{ message: { content: 'h' } }], usage: {} }),
      )
      const provider = createProvider({ apiKey: 'k' })
      for await (const _ of provider.chat({
        model: 'kimi-k2.6',
        messages: [{ role: 'user', content: 'h' }],
        stream: false,
      })) {
        // drain
      }
      const body = JSON.parse((fetch.mock.calls[0][1] as RequestInit).body as string)
      expect(body.reasoning_effort).toBe('high')
    })

    it('unknown effort string → reasoning_effort omitted', async () => {
      process.env.KIMI_REASONING_EFFORT = 'bogus'
      const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
      fetch.mockResolvedValue(
        jsonResponse(200, { choices: [{ message: { content: 'h' } }], usage: {} }),
      )
      const provider = createProvider({ apiKey: 'k' })
      for await (const _ of provider.chat({
        model: 'kimi-k2.6',
        messages: [{ role: 'user', content: 'h' }],
        stream: false,
      })) {
        // drain
      }
      const body = JSON.parse((fetch.mock.calls[0][1] as RequestInit).body as string)
      expect(body.reasoning_effort).toBeUndefined()
    })
  })
})

describe('chat() — response handling', () => {
  it('non-streaming: emits text + done with usage', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(
      jsonResponse(200, {
        choices: [{ message: { content: 'Hello' } }],
        usage: { prompt_tokens: 3, completion_tokens: 1 },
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
      { type: 'text', content: 'Hello' },
      { type: 'done', usage: { inputTokens: 3, outputTokens: 1 } },
    ])
  })

  it('streaming: parses delta.content from data: SSE lines', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(
      sseResponse([
        'data: ' + JSON.stringify({ choices: [{ delta: { content: 'foo' } }] }),
        'data: ' + JSON.stringify({ choices: [{ delta: { content: 'bar' } }] }),
        'data: [DONE]',
      ]),
    )
    const provider = createProvider({ apiKey: 'k' })
    const events: unknown[] = []
    for await (const e of provider.chat({ messages: [{ role: 'user', content: 'h' }] })) {
      events.push(e)
    }
    expect(events.filter((e) => (e as { type: string }).type === 'text')).toEqual([
      { type: 'text', content: 'foo' },
      { type: 'text', content: 'bar' },
    ])
  })

  it('streaming: a mid-stream error chunk yields partial text then a real error event and STOPS (no done)', async () => {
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
    const events: unknown[] = []
    for await (const e of provider.chat({ messages: [{ role: 'user', content: 'h' }] })) {
      events.push(e)
    }

    const text = events
      .filter((e) => (e as { type: string }).type === 'text')
      .map((e) => (e as { content: string }).content)
      .join('')
    expect(text).toBe('partial')

    const err = events.find((e) => (e as { type: string }).type === 'error') as {
      message: string
      errorKey: string
    }
    expect(err).toBeDefined()
    expect(err.message).toBe('AI rate limit exceeded. Please try again shortly.')
    expect(err.errorKey).toBe('ai.error.apiError')

    // The truncated turn must NOT report as a successful completion.
    expect(events.some((e) => (e as { type: string }).type === 'done')).toBe(false)
    // …and the error is the terminal event.
    expect((events[events.length - 1] as { type: string }).type).toBe('error')
  })

  it('401 → "configuration error" — does NOT leak upstream API key in message', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(
      jsonResponse(401, { error: { message: 'Invalid API key kimi-secret-1234' } }),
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
    expect(err.message).not.toContain('kimi-secret-1234')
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
      fetch.mockResolvedValue(
        jsonResponse(status, {
          error: {
            message: 'Not found the model kimi-k2.7-code or Permission denied',
            type: 'resource_not_found_error',
          },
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
      const err = events.find((e) => (e as { type: string }).type === 'error') as {
        message: string
      }
      expect(err.message).toBe('AI request was invalid — check the model and request parameters.')
      expect(err.message).not.toBe('AI service error. Please try again.')
    },
  )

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
    // Moonshot's own 15-minute AbortSignal.timeout (no caller signal passed)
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
    // Same shape as the network death, driven by the provider's OWN 15-minute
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
    expect(body.model).toBe('kimi-k3.1-pro-highspeed')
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

  it('flushes a tool call whose args never got a finish_reason when the stream ends', async () => {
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
                      function: { name: 'read_file', arguments: '{"path":"src' },
                    },
                  ],
                },
              },
            ],
          }),
        'data: ' +
          JSON.stringify({
            choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '.ts"}' } }] } }],
          }),
        'data: [DONE]',
      ]),
    )
    const provider = createProvider({ apiKey: 'k' })
    const events: unknown[] = []
    for await (const e of provider.chat({ messages: [{ role: 'user', content: 'h' }] })) {
      events.push(e)
    }
    expect(events.find((e) => (e as { type: string }).type === 'tool_use')).toMatchObject({
      type: 'tool_use',
      id: 'call_x',
      name: 'read_file',
      input: { path: 'src.ts' },
    })
    expect(events.some((e) => (e as { type: string }).type === 'done')).toBe(true)
  })
})

describe('secret registration', () => {
  it('registers MOONSHOT_API_KEY in the @molecule/api-secrets registry', async () => {
    await import('../index.js')
    const { getSecretDefinition } = await import('@molecule/api-secrets')
    expect(getSecretDefinition('MOONSHOT_API_KEY')).toBeDefined()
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
