/**
 * LIVE integration tests against the real OpenAI API (model `gpt-6-luna`).
 *
 * These tests make REAL API calls that cost money and are excluded from the
 * ordinary unit run (`vitest.config.ts` excludes this file). Run them only
 * through the live config:
 *
 *   npm run test:live
 *
 * They require `OPENAI_API_KEY` in the environment and FAIL LOUDLY without it —
 * they never skip silently. No fetch is mocked anywhere in this file.
 *
 * @module
 */

import { describe, expect, it } from 'vitest'

import type { AITool, ChatEvent, ChatMessage, TokenUsage } from '@molecule/api-ai'

import { createProvider } from '../provider.js'

const MODEL = 'gpt-6-luna'
const BASE_URL = 'https://api.openai.com'
const BAD_BASE_URL = 'https://nonexistent-host.invalid/v1'
const ABORT_REASON = 'live-test-abort'

if (!process.env.OPENAI_API_KEY || process.env.OPENAI_API_KEY.length === 0) {
  throw new Error(
    'OPENAI_API_KEY is not set: the live integration suite makes REAL OpenAI API calls and refuses to run without it. Set OPENAI_API_KEY (e.g. via the machine key helper) to run this suite.',
  )
}

// Config is passed explicitly (key, base URL, endpoint) so the run targets
// OpenAI's own API deterministically and never picks up an OPENAI_BASE_URL
// override meant for something else. The key is never logged or asserted on.
const apiKey = process.env.OPENAI_API_KEY
const responsesProvider = createProvider({ apiKey, baseUrl: BASE_URL, api: 'responses' })
const chatCompletionsProvider = createProvider({
  apiKey,
  baseUrl: BASE_URL,
  api: 'chat-completions',
})

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

type TextEvent = Extract<ChatEvent, { type: 'text' }>
type DoneEvent = Extract<ChatEvent, { type: 'done' }>
type ToolUseEvent = Extract<ChatEvent, { type: 'tool_use' }>
type UsageEvent = Extract<ChatEvent, { type: 'usage' }>
type ErrorEvent = Extract<ChatEvent, { type: 'error' }>

const textsOf = (events: ChatEvent[]): TextEvent[] =>
  events.filter((e): e is TextEvent => e.type === 'text')
const doneOf = (events: ChatEvent[]): DoneEvent | undefined =>
  events.find((e): e is DoneEvent => e.type === 'done')
const toolUsesOf = (events: ChatEvent[]): ToolUseEvent[] =>
  events.filter((e): e is ToolUseEvent => e.type === 'tool_use')
const usageSnapshotsOf = (events: ChatEvent[]): UsageEvent[] =>
  events.filter((e): e is UsageEvent => e.type === 'usage')
const errorEventsOf = (events: ChatEvent[]): ErrorEvent[] =>
  events.filter((e): e is ErrorEvent => e.type === 'error')

/** Collect every event, printing the round-trip time and event mix for the report. */
async function collect(label: string, iterable: AsyncIterable<ChatEvent>): Promise<ChatEvent[]> {
  const started = Date.now()
  const events: ChatEvent[] = []
  for await (const event of iterable) events.push(event)
  const counts = new Map<string, number>()
  for (const event of events) counts.set(event.type, (counts.get(event.type) ?? 0) + 1)
  console.log(`[live] ${label}: ${Date.now() - started}ms ${JSON.stringify([...counts])}`)
  return events
}

const userMessage = (text: string): ChatMessage[] => [{ role: 'user', content: text }]

/**
 * Keep pulling after a caller abort until the generator throws: the transport
 * may still deliver chunks it had ALREADY buffered when the abort fired, so the
 * very next read can resolve with a real event (observed live on
 * chat/completions). The adapter's contract is that the CALLER's abort reason
 * propagates as a throw — asserted here — and that this happens promptly rather
 * than hanging (bounded by this loop's deadline and the suite's test timeout).
 */
async function nextUntilAbort(iterator: AsyncIterator<ChatEvent>): Promise<unknown> {
  const deadline = Date.now() + 15_000
  while (Date.now() < deadline) {
    try {
      const next = await iterator.next()
      if (next.done) throw new Error('stream completed normally after the caller aborted')
    } catch (error) {
      return error
    }
  }
  throw new Error('generator neither threw the abort reason nor completed within 15s')
}

const weatherTool: AITool = {
  name: 'get_weather',
  description: 'Get the current weather for a city.',
  parameters: {
    type: 'object',
    properties: { city: { type: 'string' } },
    required: ['city'],
  },
  execute: async () => ({ temperatureC: 21, conditions: 'sunny' }),
}

/** A tiny stand-in document payload. The adapter never forwards the bytes to OpenAI — it replaces the block with a visible text notice — so validity does not matter on this provider. */
const fakePdfBase64 = Buffer.from(
  '%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n%%EOF',
).toString('base64')

const attachmentMessage = (): ChatMessage[] => [
  {
    role: 'user',
    content: [
      {
        type: 'text',
        text: 'I attached a document to this message. Can you open and read it? One short sentence.',
      },
      { type: 'document', mediaType: 'application/pdf', data: fakePdfBase64, filename: 'note.pdf' },
    ],
  },
]

const searchMessages = (): ChatMessage[] => [
  {
    role: 'user',
    content:
      'Use web search to find the current price of one Bitcoin in US dollars, then state it in one sentence.',
  },
]

/**
 * gpt-6-luna rejects every tool-carrying request on /v1/chat/completions while
 * the model's (default) reasoning effort is active — vendor error, confirmed
 * live 2026-12-06: "Function tools with reasoning_effort are not supported for
 * gpt-6-luna in /v1/chat/completions. To use function tools, use /v1/responses
 * or set reasoning_effort to 'none'." The adapter maps `thinking.effort` to
 * `reasoning_effort`, so tool-carrying chat-completions requests opt out with
 * effort 'none'.
 */
const effortNone = { type: 'enabled' as const, budgetTokens: 0, effort: 'none' }

// ---------------------------------------------------------------------------
// Responses API path (`/v1/responses`) — the adapter default on api.openai.com
// ---------------------------------------------------------------------------

describe('OpenAI Responses API path (live)', () => {
  it('a. streams text with a final done carrying positive token usage', async () => {
    const events = await collect(
      'responses streaming text',
      responsesProvider.chat({
        model: MODEL,
        messages: userMessage('Reply with exactly: hello'),
        stream: true,
        maxTokens: 256,
      }),
    )
    expect(events.length).toBeGreaterThan(0)
    expect(textsOf(events).length).toBeGreaterThan(0)
    const done = doneOf(events)
    expect(done).toBeDefined()
    expect(events[events.length - 1]?.type).toBe('done')
    expect(done?.usage.inputTokens).toBeGreaterThan(0)
    expect(done?.usage.outputTokens).toBeGreaterThan(0)
    console.log(`[live] responses streaming usage: ${JSON.stringify(done?.usage)}`)
  })

  it('b. non-streaming call returns text and done', async () => {
    const events = await collect(
      'responses non-streaming',
      responsesProvider.chat({
        model: MODEL,
        messages: userMessage('Reply with exactly: pong'),
        stream: false,
        maxTokens: 256,
      }),
    )
    expect(textsOf(events).length).toBeGreaterThan(0)
    const done = doneOf(events)
    expect(done).toBeDefined()
    expect(events[events.length - 1]?.type).toBe('done')
    expect(done?.usage.inputTokens).toBeGreaterThan(0)
    expect(done?.usage.outputTokens).toBeGreaterThan(0)
    console.log(`[live] responses non-streaming usage: ${JSON.stringify(done?.usage)}`)
  })

  it('c. returns a tool_use event with the requested tool and a parsed city argument', async () => {
    const events = await collect(
      'responses tool call',
      responsesProvider.chat({
        model: MODEL,
        messages: userMessage('What is the weather in Paris right now?'),
        tools: [weatherTool],
        toolChoice: { type: 'tool', name: 'get_weather' },
        stream: true,
        maxTokens: 128,
      }),
    )
    expect(doneOf(events)).toBeDefined()
    const toolUses = toolUsesOf(events)
    expect(toolUses.length).toBeGreaterThan(0)
    expect(toolUses[0]?.name).toBe('get_weather')
    expect(typeof toolUses[0]?.input).toBe('object')
    expect((toolUses[0]?.input as Record<string, unknown>).city).toEqual(expect.any(String))
    console.log(`[live] responses tool_use input: ${JSON.stringify(toolUses[0]?.input)}`)
  })

  it('d. accepts a document attachment (sent as a visible text notice) and replies with text', async () => {
    const events = await collect(
      'responses document attachment',
      responsesProvider.chat({
        model: MODEL,
        messages: attachmentMessage(),
        stream: true,
        maxTokens: 256,
      }),
    )
    expect(doneOf(events)).toBeDefined()
    const texts = textsOf(events)
    expect(texts.length).toBeGreaterThan(0)
    const reply = texts
      .map((e) => e.content)
      .join('')
      .slice(0, 300)
    console.log(`[live] responses attachment reply: ${reply}`)
    console.log(
      `[live] responses attachment acknowledges the notice: ${/attach|document|pdf|cannot|can't|unable|not support|open/i.test(reply)}`,
    )
  })

  it('e. accepts a Responses-style extraBody tunable (text.verbosity)', async () => {
    const events = await collect(
      'responses extraBody text.verbosity',
      responsesProvider.chat({
        model: MODEL,
        messages: userMessage('Reply with one short sentence about the sky.'),
        stream: true,
        maxTokens: 256,
        extraBody: { text: { verbosity: 'low' } },
      }),
    )
    expect(doneOf(events)).toBeDefined()
    expect(textsOf(events).length).toBeGreaterThan(0)
  })

  it('f. a transport failure yields exactly one sanitized error event, not a throw', async () => {
    const badProvider = createProvider({
      apiKey,
      baseUrl: BAD_BASE_URL,
      api: 'responses',
    })
    const events = await collect(
      'responses transport failure',
      badProvider.chat({
        model: MODEL,
        messages: userMessage('hello'),
        stream: true,
        maxTokens: 64,
      }),
    )
    expect(events).toHaveLength(1)
    const [errorEvent] = errorEventsOf(events)
    expect(errorEvent?.type).toBe('error')
    expect(errorEvent?.errorKey).toBe('ai.error.apiError')
  })

  it('g. propagates the caller abort reason and does not hang', async () => {
    const controller = new AbortController()
    const iterable = responsesProvider.chat({
      model: MODEL,
      messages: userMessage('Count from 1 to 60, one number per line.'),
      stream: true,
      maxTokens: 300,
      signal: controller.signal,
    })
    const iterator = iterable[Symbol.asyncIterator]()
    const first = await iterator.next()
    expect(first.done).toBe(false)
    controller.abort(ABORT_REASON)
    expect(await nextUntilAbort(iterator)).toBe(ABORT_REASON)
    console.log(
      `[live] responses abort: first event was ${String(first.value.type)}, abort propagated`,
    )
  })

  it('h. web search: request accepted, streams, and done usage carries webSearchRequests', async () => {
    const events = await collect(
      'responses web search',
      responsesProvider.chat({
        model: MODEL,
        messages: searchMessages(),
        tools: [weatherTool],
        serverTools: [{ type: 'web_search', name: 'web_search' }],
        stream: true,
        maxTokens: 800,
      }),
    )
    expect(doneOf(events)).toBeDefined()
    expect(events.length).toBeGreaterThan(1)
    expect(events.some((e) => e.type === 'error')).toBe(false)
    const done = doneOf(events)
    const searchCount = done?.usage.webSearchRequests
    expect(searchCount === undefined || typeof searchCount === 'number').toBe(true)
    if (searchCount !== undefined) expect(searchCount).toBeGreaterThan(0)
    console.log(
      `[live] responses web search done.usage: ${JSON.stringify(done?.usage)} (webSearchRequests ${searchCount === undefined ? 'ABSENT — 0 searches, model chose not to search' : searchCount})`,
    )
    const snapshots = usageSnapshotsOf(events)
    console.log(
      `[live] responses web search mid-stream usage events: ${snapshots.length}${snapshots.length > 0 ? ` first=${JSON.stringify(snapshots[0]?.usage)}` : ''}`,
    )
  })

  it('i. a repeated system prompt is read from the cache on a GPT-6.2 model', async () => {
    // Verified live 2026-12-06: GPT-6.2 models bill the top-level `instructions`
    // field uncached on every request (an identical second request read 0
    // cached tokens), while the same text as the first developer message in
    // `input` is cached from the second request on. The adapter sends the
    // system prompt the second way, so a repeated request must read the cache.
    // A cache read is routed, not guaranteed, so one miss is asked again — the
    // old placement never read the cache, in any attempt.
    const system =
      'You are a probe assistant. Rules that never change follow.\n' +
      Array.from(
        { length: 60 },
        (_, i) =>
          `Rule ${i + 1}: the prefix rule block ${i + 1} is filler to push the system prompt past the cacheable minimum; it must stay byte-identical across requests.`,
      ).join('\n')
    const messages = [{ role: 'user', content: 'Reply with exactly: OK' }]
    const ask = async (): Promise<TokenUsage> => {
      const events = await collect(
        'responses cache read',
        responsesProvider.chat({
          model: 'gpt-6.2-sol',
          system,
          messages,
          stream: false,
          maxTokens: 4000,
        }),
      )
      expect(events.some((e) => e.type === 'error')).toBe(false)
      const done = doneOf(events)
      expect(done).toBeDefined()
      return done!.usage
    }
    await ask()
    let read = 0
    for (let attempt = 1; attempt <= 3 && read === 0; attempt++) {
      const usage = await ask()
      console.log(
        `[live] responses cache read attempt ${attempt}: input=${usage.inputTokens} cacheRead=${usage.cacheReadInputTokens ?? 0} cacheWrite=${usage.cacheCreationInputTokens ?? 0}`,
      )
      read = usage.cacheReadInputTokens ?? 0
    }
    expect(read).toBeGreaterThan(0)
  })

  it('j. a system message in the conversation that carries content blocks is honoured', async () => {
    // A system-role ChatMessage with blocks becomes a system input item whose
    // parts are input_text; the vendor must accept it and follow it.
    const events = await collect(
      'responses system message blocks',
      responsesProvider.chat({
        model: MODEL,
        messages: [
          {
            role: 'system',
            content: [
              {
                type: 'text',
                text: 'You are a test assistant. Whatever the user asks, answer with exactly the single word PINEAPPLE and nothing else.',
              },
            ],
          },
          { role: 'user', content: 'What is the capital of France?' },
        ],
        stream: false,
        maxTokens: 2000,
      }),
    )
    expect(events.some((e) => e.type === 'error')).toBe(false)
    const text = events
      .filter((e) => e.type === 'text')
      .map((e) => (e as { content: string }).content)
      .join('')
    console.log(`[live] responses system message blocks reply: ${JSON.stringify(text)}`)
    expect(text.toUpperCase()).toContain('PINEAPPLE')
  })
})

// ---------------------------------------------------------------------------
// Chat Completions path (`/v1/chat/completions`)
// ---------------------------------------------------------------------------

describe('OpenAI Chat Completions path (live)', () => {
  it('a. streams text with a final done carrying positive token usage', async () => {
    const events = await collect(
      'cc streaming text',
      chatCompletionsProvider.chat({
        model: MODEL,
        messages: userMessage('Reply with exactly: hello'),
        stream: true,
        maxTokens: 256,
      }),
    )
    expect(events.length).toBeGreaterThan(0)
    expect(textsOf(events).length).toBeGreaterThan(0)
    const done = doneOf(events)
    expect(done).toBeDefined()
    expect(events[events.length - 1]?.type).toBe('done')
    expect(done?.usage.inputTokens).toBeGreaterThan(0)
    expect(done?.usage.outputTokens).toBeGreaterThan(0)
    console.log(`[live] cc streaming usage: ${JSON.stringify(done?.usage)}`)
  })

  it('b. non-streaming call returns text and done', async () => {
    const events = await collect(
      'cc non-streaming',
      chatCompletionsProvider.chat({
        model: MODEL,
        messages: userMessage('Reply with exactly: pong'),
        stream: false,
        maxTokens: 256,
      }),
    )
    expect(textsOf(events).length).toBeGreaterThan(0)
    const done = doneOf(events)
    expect(done).toBeDefined()
    expect(events[events.length - 1]?.type).toBe('done')
    console.log(`[live] cc non-streaming usage: ${JSON.stringify(done?.usage)}`)
  })

  it('c. tool_use_start arrives before tool_use, and the parsed input has a city', async () => {
    const events = await collect(
      'cc tool call',
      chatCompletionsProvider.chat({
        model: MODEL,
        messages: userMessage('What is the weather in Paris right now?'),
        tools: [weatherTool],
        toolChoice: { type: 'tool', name: 'get_weather' },
        // Vendor-documented limit: gpt-6-luna takes function tools on this
        // endpoint only with reasoning_effort 'none' (see effortNone above).
        thinking: effortNone,
        stream: true,
        maxTokens: 128,
      }),
    )
    expect(doneOf(events)).toBeDefined()
    const startIdx = events.findIndex((e) => e.type === 'tool_use_start')
    const toolUses = toolUsesOf(events)
    expect(toolUses.length).toBeGreaterThan(0)
    expect(toolUses[0]?.name).toBe('get_weather')
    expect((toolUses[0]?.input as Record<string, unknown>).city).toEqual(expect.any(String))
    expect(startIdx).toBeGreaterThanOrEqual(0)
    expect(events.findIndex((e) => e.type === 'tool_use')).toBeGreaterThan(startIdx)
    console.log(`[live] cc tool_use input: ${JSON.stringify(toolUses[0]?.input)}`)
  })

  it('d. accepts a document attachment (sent as a visible text notice) and replies with text', async () => {
    const events = await collect(
      'cc document attachment',
      chatCompletionsProvider.chat({
        model: MODEL,
        messages: attachmentMessage(),
        stream: true,
        maxTokens: 256,
      }),
    )
    expect(doneOf(events)).toBeDefined()
    const texts = textsOf(events)
    expect(texts.length).toBeGreaterThan(0)
    const reply = texts
      .map((e) => e.content)
      .join('')
      .slice(0, 300)
    console.log(`[live] cc attachment reply: ${reply}`)
    console.log(
      `[live] cc attachment acknowledges the notice: ${/attach|document|pdf|cannot|can't|unable|not support|open/i.test(reply)}`,
    )
  })

  it('e. accepts a chat-completions extraBody tunable (verbosity)', async () => {
    const events = await collect(
      'cc extraBody verbosity',
      chatCompletionsProvider.chat({
        model: MODEL,
        messages: userMessage('Reply with one short sentence about the sky.'),
        stream: true,
        maxTokens: 256,
        extraBody: { verbosity: 'low' },
      }),
    )
    expect(doneOf(events)).toBeDefined()
    expect(textsOf(events).length).toBeGreaterThan(0)
  })

  it('f. a transport failure yields exactly one sanitized error event, not a throw', async () => {
    const badProvider = createProvider({
      apiKey,
      baseUrl: BAD_BASE_URL,
      api: 'chat-completions',
    })
    const events = await collect(
      'cc transport failure',
      badProvider.chat({
        model: MODEL,
        messages: userMessage('hello'),
        stream: true,
        maxTokens: 64,
      }),
    )
    expect(events).toHaveLength(1)
    const [errorEvent] = errorEventsOf(events)
    expect(errorEvent?.type).toBe('error')
    expect(errorEvent?.errorKey).toBe('ai.error.apiError')
  })

  it('g. propagates the caller abort reason and does not hang', async () => {
    const controller = new AbortController()
    const iterable = chatCompletionsProvider.chat({
      model: MODEL,
      messages: userMessage('Count from 1 to 60, one number per line.'),
      stream: true,
      maxTokens: 300,
      signal: controller.signal,
    })
    const iterator = iterable[Symbol.asyncIterator]()
    const first = await iterator.next()
    expect(first.done).toBe(false)
    controller.abort(ABORT_REASON)
    expect(await nextUntilAbort(iterator)).toBe(ABORT_REASON)
    console.log(`[live] cc abort: first event was ${String(first.value.type)}, abort propagated`)
  })

  it('h. serverTools on this path: adapter ignores them — report what the API does', async () => {
    // The adapter drops `serverTools` on chat/completions (no server-side tools
    // there), so the request goes out as an ORDINARY chat completion with only
    // the function tool (with reasoning_effort 'none' — see effortNone above).
    // This test just records what the real API returns.
    const events = await collect(
      'cc serverTools ignored',
      chatCompletionsProvider.chat({
        model: MODEL,
        messages: searchMessages(),
        tools: [weatherTool],
        serverTools: [{ type: 'web_search', name: 'web_search' }],
        thinking: effortNone,
        stream: true,
        maxTokens: 300,
      }),
    )
    expect(doneOf(events)).toBeDefined()
    expect(events.some((e) => e.type === 'error')).toBe(false)
    const done = doneOf(events)
    console.log(
      `[live] cc serverTools: request accepted with NO server tool sent; done.usage=${JSON.stringify(done?.usage)}; webSearchRequests present=${done?.usage.webSearchRequests !== undefined}; tool_was_called=${toolUsesOf(events).length > 0}`,
    )
  })

  it('i. reasoning request succeeds on this path; record any reasoning_content', async () => {
    const events = await collect(
      'cc reasoning effort',
      chatCompletionsProvider.chat({
        model: MODEL,
        messages: userMessage('What is 17 times 23? Work it out, then give just the number.'),
        stream: true,
        maxTokens: 512,
        thinking: { type: 'enabled', budgetTokens: 128, effort: 'low' },
      }),
    )
    // The adapter maps thinking.effort to `reasoning_effort` on this path. The
    // check asserts only that the reasoning request SUCCEEDS — whether OpenAI's
    // own API returns any `reasoning_content` field here is recorded, not
    // asserted (it is a BYO-endpoint behavior; OpenAI reports reasoning as
    // usage, not content).
    expect(doneOf(events)).toBeDefined()
    expect(events.some((e) => e.type === 'error')).toBe(false)
    const done = doneOf(events)
    expect(done?.usage.outputTokens).toBeGreaterThan(0)
    const thinkingCount = events.filter((e) => e.type === 'thinking').length
    console.log(
      `[live] cc reasoning: thinking events=${thinkingCount} reasoningOutputTokens=${String(done?.usage.reasoningOutputTokens)} usage=${JSON.stringify(done?.usage)}`,
    )
  })
})
