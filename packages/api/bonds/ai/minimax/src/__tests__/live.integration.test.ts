/**
 * LIVE integration tests against the real MiniMax API (`minimax-m3.1-flash`).
 *
 * These make real, billable vendor calls (short prompts, small `maxTokens`).
 * They run ONLY through `vitest.live.config.ts` (`npm run test:live`) with
 * `MINIMAX_API_KEY` in the environment; the plain unit run excludes this file.
 * The file refuses to run silently: without the key it throws at collection.
 *
 * M3.1 always thinks upstream (`thinking: {type:'disabled'}` is a 400) and
 * tunes depth with reasoning_effort (low|medium|high|xhigh|max, API default
 * max), so every call resolves `thinking.effort: 'low'` — the vendor-documented
 * cheapest depth — to keep the live run fast and cheap. On the Responses path
 * (`/v1/responses`, used when server tools are present on an official host)
 * reasoning tokens count toward `max_output_tokens`, so those calls raise the
 * cap accordingly.
 *
 * No fetch mock is installed here — every assertion below is about what the
 * adapter guarantees (event types, usage fields, tool names and their order,
 * and in h4 the URL the adapter called), never about the wording of the
 * model's answer.
 */

import { describe, expect, it } from 'vitest'

import type { ChatEvent, ChatParams } from '@molecule/api-ai'

import { createProvider } from '../provider.js'

const KEY_VAR = 'MINIMAX_API_KEY'
const MODEL = 'minimax-m3.1-flash'
/**
 * The abstract web-search server tool marker (see `ServerTool`). On MiniMax's
 * official hosts this routes the request to the Responses API, the vendor's
 * only interface with server-side web search (Beta,
 * https://platform.minimax.io/docs/guides/server-tools.md).
 */
const WEB_SEARCH = { type: 'web_search', name: 'web_search' }

const apiKey = process.env[KEY_VAR]
if (!apiKey) {
  throw new Error(
    `Live integration tests require ${KEY_VAR} in the environment. Run them via ` +
      '`npm run test:live` through the key runner — do not silence or skip this file.',
  )
}

/** A real 1x1 PNG (valid signature through IEND). */
const PNG_1X1_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII='

/** A tiny well-formed single-page PDF, base64-encoded. */
const TINY_PDF_BASE64 = Buffer.from(
  '%PDF-1.4\n' +
    '1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n' +
    '2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n' +
    '3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]>>endobj\n' +
    'trailer<</Size 4/Root 1 0 R>>\n%%EOF',
  'utf8',
).toString('base64')

type DoneEvent = Extract<ChatEvent, { type: 'done' }>
type ErrorEvent = Extract<ChatEvent, { type: 'error' }>
type ToolUseEvent = Extract<ChatEvent, { type: 'tool_use' }>
type ToolUseStartEvent = Extract<ChatEvent, { type: 'tool_use_start' }>

/** The vendor-documented cheapest reasoning depth for minimax-m3.1-flash. */
const LOW_THINKING = { type: 'enabled' as const, budgetTokens: 16_000, effort: 'low' }

/**
 * Drain one provider stream, timing it and logging the event mix for the run report.
 *
 * @param label - Short check name for the log line.
 * @param iter - The provider's chat stream.
 * @returns The full event list and the round-trip time in ms.
 */
async function timedCollect(
  label: string,
  iter: AsyncIterable<ChatEvent>,
): Promise<{ events: ChatEvent[]; ms: number }> {
  const startedAt = Date.now()
  const events: ChatEvent[] = []
  for await (const event of iter) events.push(event)
  const ms = Date.now() - startedAt
  const counts = new Map<string, number>()
  for (const event of events) counts.set(event.type, (counts.get(event.type) ?? 0) + 1)
  console.info(
    `[minimax-live] ${label}: ${ms} ms, ${events.length} events ` +
      `[${[...counts].map(([type, n]) => `${type}=${n}`).join(' ')}]`,
  )
  return { events, ms }
}

/**
 * The `done` event of a drained stream, when it produced one.
 *
 * @param events - The drained event list.
 * @returns The done event, or undefined.
 */
function doneOf(events: ChatEvent[]): DoneEvent | undefined {
  return events.find((event): event is DoneEvent => event.type === 'done')
}

/**
 * The concatenated text of a drained stream.
 *
 * @param events - The drained event list.
 * @returns All text content joined.
 */
function textOf(events: ChatEvent[]): string {
  return events
    .filter((event): event is Extract<ChatEvent, { type: 'text' }> => event.type === 'text')
    .map((event) => event.content)
    .join('')
}

/**
 * Every error event of a drained stream.
 *
 * @param events - The drained event list.
 * @returns The error events.
 */
function errorsOf(events: ChatEvent[]): ErrorEvent[] {
  return events.filter((event): event is ErrorEvent => event.type === 'error')
}

describe('MiniMax live API (minimax-m3.1-flash)', () => {
  it('a. streaming text: text events, a final done, and usage with positive counts', async () => {
    const provider = createProvider({ apiKey })
    const { events } = await timedCollect(
      'a streaming',
      provider.chat({
        model: MODEL,
        messages: [{ role: 'user', content: 'What is 2+2? Answer with just the number.' }],
        stream: true,
        maxTokens: 512,
        thinking: LOW_THINKING,
      }),
    )
    expect(errorsOf(events)).toEqual([])
    expect(events.some((event) => event.type === 'text')).toBe(true)
    const done = doneOf(events)
    expect(done).toBeDefined()
    expect(done?.usage.inputTokens).toBeGreaterThan(0)
    expect(done?.usage.outputTokens).toBeGreaterThan(0)
    console.info(
      `[minimax-live] a usage: input=${done?.usage.inputTokens} output=${done?.usage.outputTokens} reasoning=${done?.usage.reasoningOutputTokens}`,
    )
  })

  it('b. non-streaming: text and done', async () => {
    const provider = createProvider({ apiKey })
    const { events } = await timedCollect(
      'b non-streaming',
      provider.chat({
        model: MODEL,
        messages: [{ role: 'user', content: 'Name the capital of France in one word.' }],
        stream: false,
        maxTokens: 512,
        thinking: LOW_THINKING,
      }),
    )
    expect(errorsOf(events)).toEqual([])
    expect(textOf(events).length).toBeGreaterThan(0)
    const done = doneOf(events)
    expect(done).toBeDefined()
    console.info(
      `[minimax-live] b usage: input=${done?.usage.inputTokens} output=${done?.usage.outputTokens}`,
    )
  })

  it('c. tool call: tool_use_start arrives before tool_use named get_weather with a city', async () => {
    const provider = createProvider({ apiKey })
    const { events } = await timedCollect(
      'c tool call',
      provider.chat({
        model: MODEL,
        messages: [
          {
            role: 'user',
            content:
              'Look up the current weather in Paris using the get_weather tool, then say one short sentence about it.',
          },
        ],
        tools: [
          {
            name: 'get_weather',
            description: 'Get the current weather for a city.',
            parameters: {
              type: 'object',
              properties: { city: { type: 'string', description: 'City name' } },
              required: ['city'],
            },
            execute: async () => ({ temperatureC: 18, condition: 'sunny' }),
          },
        ],
        // Forced choice keeps this check on the ADAPTER (its tool-call event
        // pipeline) rather than on the model's willingness to call a tool.
        // MiniMax enforces a forced tool_choice (live-probed by the catalog).
        toolChoice: 'required',
        stream: true,
        maxTokens: 512,
        thinking: LOW_THINKING,
      }),
    )
    expect(errorsOf(events)).toEqual([])
    const firstUseIndex = events.findIndex((event) => event.type === 'tool_use')
    const firstStartIndex = events.findIndex((event) => event.type === 'tool_use_start')
    expect(firstUseIndex).toBeGreaterThanOrEqual(0)
    expect(firstStartIndex).toBeGreaterThanOrEqual(0)
    // The adapter surfaces the start once id + name are known, BEFORE the
    // arguments finish streaming and the completed tool_use is released.
    expect(firstStartIndex).toBeLessThan(firstUseIndex)
    const use = events[firstUseIndex] as ToolUseEvent
    expect(use.name).toBe('get_weather')
    const input = use.input as Record<string, unknown>
    expect(typeof input.city).toBe('string')
    const start = events[firstStartIndex] as ToolUseStartEvent
    expect(start.name).toBe('get_weather')
    console.info(`[minimax-live] c tool input: ${JSON.stringify(use.input)}`)
  })

  it('d. attachments: text + PDF document + 1x1 PNG image accepted and answered', async () => {
    const provider = createProvider({ apiKey })
    const { events } = await timedCollect(
      'd attachments',
      provider.chat({
        model: MODEL,
        messages: [
          {
            role: 'user',
            content: [
              {
                type: 'text',
                text: 'I attached a PDF document and a small PNG image. In one short sentence, say whether you can read their contents.',
              },
              {
                type: 'document',
                mediaType: 'application/pdf',
                data: TINY_PDF_BASE64,
                filename: 'tiny.pdf',
              },
              { type: 'image', mediaType: 'image/png', data: PNG_1X1_BASE64 },
            ],
          },
        ],
        stream: true,
        maxTokens: 512,
        thinking: LOW_THINKING,
      }),
    )
    // The request must be ACCEPTED — no error event of any kind.
    expect(errorsOf(events)).toEqual([])
    expect(textOf(events).length).toBeGreaterThan(0)
    expect(doneOf(events)).toBeDefined()
    // Recorded, not asserted: whether the reply acknowledges the attachment it
    // cannot open (the adapter turns the document block into a text placeholder).
    console.info(`[minimax-live] d reply: ${JSON.stringify(textOf(events))}`)
  })

  it('e. extraBody: documented reasoning_effort tunable rides through and is accepted', async () => {
    const provider = createProvider({ apiKey })
    const { events } = await timedCollect(
      'e extraBody',
      provider.chat({
        model: MODEL,
        messages: [{ role: 'user', content: 'Say hello in one word.' }],
        stream: true,
        maxTokens: 512,
        // m3.1-flash documents reasoning_effort low|medium|high|xhigh|max
        // (API default max). Sent here through extraBody, without the bond's
        // own thinking block, so the value on the wire is the caller's
        // extraBody alone.
        extraBody: { reasoning_effort: 'low' },
      }),
    )
    expect(errorsOf(events)).toEqual([])
    expect(doneOf(events)).toBeDefined()
  })

  it('f. unreachable host: no throw, exactly one sanitized error event', async () => {
    const provider = createProvider({ apiKey, baseUrl: 'https://nonexistent-host.invalid/v1' })
    const { events } = await timedCollect(
      'f transport failure',
      provider.chat({
        model: MODEL,
        messages: [{ role: 'user', content: 'hi' }],
        stream: true,
        maxTokens: 64,
      }),
    )
    expect(events).toHaveLength(1)
    expect(events[0]?.type).toBe('error')
    expect((events[0] as ErrorEvent).errorKey).toBe('ai.error.apiError')
  })

  it('g. caller abort: the generator throws the caller abort reason and the process does not hang', async () => {
    const provider = createProvider({ apiKey })
    const controller = new AbortController()
    const received: ChatEvent[] = []
    let thrown: unknown
    try {
      for await (const event of provider.chat({
        model: MODEL,
        messages: [{ role: 'user', content: 'Count slowly from one to thirty.' }],
        stream: true,
        maxTokens: 512,
        thinking: LOW_THINKING,
        signal: controller.signal,
      })) {
        received.push(event)
        // Abort as soon as the first event of the reply has reached the caller.
        if (received.length === 1) controller.abort('live-test-caller-abort')
      }
    } catch (error) {
      thrown = error
    }
    expect(received.length).toBeGreaterThan(0)
    // The reply never completed: no done event reached the caller.
    expect(doneOf(received)).toBeUndefined()
    expect(thrown).toBe('live-test-caller-abort')
    // The throw above already proves the generator ended; this proves the
    // event loop is free afterwards (no dangling stream keeping the process busy).
    await new Promise<void>((resolve) => setTimeout(resolve, 250))
  })
})

// ---------------------------------------------------------------------------
// Responses API + web search (h1–h4). Server tools route official-host
// requests to /v1/responses, MiniMax's only interface with server-side web
// search (Beta, https://platform.minimax.io/docs/guides/server-tools.md).
// Searches are metered from the vendor's own per-request signal — the
// `web_search_call` output items (usage carries no search count; MiniMax
// prices web search at "$0.01 / request",
// https://platform.minimax.io/docs/pricing/overview, "Server Tools").
// ---------------------------------------------------------------------------
describe('MiniMax live API — Responses path with web search', () => {
  const WEATHER_TOOL = {
    name: 'get_weather',
    description: 'Get the current weather for a city.',
    parameters: {
      type: 'object',
      properties: { city: { type: 'string', description: 'City name' } },
      required: ['city'],
    },
    execute: async () => ({ temperatureC: 18, condition: 'sunny', source: 'test-fixture' }),
  }

  it('h1. web search + function tool, streaming: usage snapshot, done, and webSearchRequests >= 1', async () => {
    const provider = createProvider({ apiKey })
    const { events, ms } = await timedCollect(
      'h1 responses streaming search',
      provider.chat({
        model: MODEL,
        messages: [
          {
            role: 'user',
            content:
              'Search the web for the latest MiniMax M-series flagship model announcement. ' +
              'Call the report_name tool with the model name, then answer with one short sentence.',
          },
        ],
        tools: [
          {
            name: 'report_name',
            description: 'Report the announced model name',
            parameters: {
              type: 'object',
              properties: { name: { type: 'string' } },
              required: ['name'],
            },
            execute: async () => ({ name: 'test' }),
          },
        ],
        serverTools: [WEB_SEARCH],
        stream: true,
        maxTokens: 1500,
        thinking: LOW_THINKING,
      }),
    )
    expect(errorsOf(events)).toEqual([])
    const done = doneOf(events)
    expect(done).toBeDefined()
    // The vendor reports searches as web_search_call output items (one or more
    // for this prompt); the bond meters them on the final usage.
    expect(done?.usage.webSearchRequests).toBeGreaterThanOrEqual(1)
    // A mid-stream usage snapshot fired when a search started.
    expect(events.some((event) => event.type === 'usage')).toBe(true)
    console.info(
      `[minimax-live] h1 usage: input=${done?.usage.inputTokens} output=${done?.usage.outputTokens} ` +
        `reasoning=${done?.usage.reasoningOutputTokens} webSearchRequests=${done?.usage.webSearchRequests}`,
    )
    expect(ms).toBeLessThan(120_000)
  })

  it('h2. web search + function tool, non-streaming: output items parsed, done with webSearchRequests >= 1', async () => {
    const provider = createProvider({ apiKey })
    const { events } = await timedCollect(
      'h2 responses non-streaming search',
      provider.chat({
        model: MODEL,
        messages: [
          {
            role: 'user',
            content:
              'Search the web for what the current stable Debian release is. ' +
              'Call the report_answer tool with the version number, then answer with one short sentence.',
          },
        ],
        tools: [
          {
            name: 'report_answer',
            description: 'Report the answer found',
            parameters: {
              type: 'object',
              properties: { answer: { type: 'string' } },
              required: ['answer'],
            },
            execute: async () => ({ answer: 'test' }),
          },
        ],
        serverTools: [WEB_SEARCH],
        stream: false,
        maxTokens: 1500,
        thinking: LOW_THINKING,
      }),
    )
    expect(errorsOf(events)).toEqual([])
    const done = doneOf(events)
    expect(done).toBeDefined()
    expect(done?.usage.webSearchRequests).toBeGreaterThanOrEqual(1)
    console.info(
      `[minimax-live] h2 usage: input=${done?.usage.inputTokens} output=${done?.usage.outputTokens} ` +
        `webSearchRequests=${done?.usage.webSearchRequests} text=${JSON.stringify(textOf(events)).slice(0, 200)}`,
    )
  })

  it('h3. two-turn tool conversation on the Responses path: tool_use, then final text after the tool result, no identical-call loop', async () => {
    const provider = createProvider({ apiKey })
    const ask: ChatParams['messages'] = [
      {
        role: 'user',
        content:
          'Use the get_weather tool for Paris, then tell me the temperature in one short sentence.',
      },
    ]

    // Turn 1: the model calls get_weather.
    const turn1 = await timedCollect(
      'h3 turn1',
      provider.chat({
        model: MODEL,
        messages: ask,
        tools: [WEATHER_TOOL],
        serverTools: [WEB_SEARCH],
        stream: false,
        maxTokens: 1200,
        thinking: LOW_THINKING,
      }),
    )
    expect(errorsOf(turn1.events)).toEqual([])
    const use = turn1.events.find((event): event is ToolUseEvent => event.type === 'tool_use')
    expect(use).toBeDefined()
    expect(use?.name).toBe('get_weather')
    const parisCall = { name: use?.name, input: use?.input }

    // Turn 2 (follow-up 1): the full conversation again with the tool result.
    const withResult: ChatParams['messages'] = [
      ...ask,
      {
        role: 'assistant',
        content: [{ type: 'tool_use', id: use!.id, name: use!.name, input: use!.input }],
      },
      {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: use!.id,
            content: JSON.stringify({
              temperatureC: 18,
              condition: 'sunny',
              source: 'test-fixture',
            }),
          },
        ],
      },
    ]
    const turn2 = await timedCollect(
      'h3 turn2',
      provider.chat({
        model: MODEL,
        messages: withResult,
        tools: [WEATHER_TOOL],
        serverTools: [WEB_SEARCH],
        stream: false,
        maxTokens: 1200,
        thinking: LOW_THINKING,
      }),
    )
    expect(errorsOf(turn2.events)).toEqual([])
    // Final text, and no identical repeat of the Paris call (stateless replay
    // lets the model see its own tool call + result; there is no loop).
    expect(textOf(turn2.events).length).toBeGreaterThan(0)
    const repeated = (event: ChatEvent): boolean =>
      event.type === 'tool_use' &&
      event.name === parisCall.name &&
      JSON.stringify(event.input) === JSON.stringify(parisCall.input)
    expect(turn2.events.some(repeated)).toBe(false)
    console.info(
      `[minimax-live] h3 turn2 reply: ${JSON.stringify(textOf(turn2.events)).slice(0, 200)}`,
    )

    // Turn 3 (follow-up 2): a NEW call for another city, not the Paris one.
    const turn3 = await timedCollect(
      'h3 turn3',
      provider.chat({
        model: MODEL,
        messages: [
          ...withResult,
          { role: 'assistant', content: [{ type: 'text', text: textOf(turn2.events) }] },
          { role: 'user', content: 'Now do the same for Tokyo.' },
        ],
        tools: [WEATHER_TOOL],
        serverTools: [WEB_SEARCH],
        stream: false,
        maxTokens: 1200,
        thinking: LOW_THINKING,
      }),
    )
    expect(errorsOf(turn3.events)).toEqual([])
    const tokyo = turn3.events.find((event): event is ToolUseEvent => event.type === 'tool_use')
    expect(tokyo).toBeDefined()
    expect((tokyo?.input as { city?: string }).city).toBe('Tokyo')
    expect(turn3.events.some(repeated)).toBe(false)
    console.info(`[minimax-live] h3 turn3 tool input: ${JSON.stringify(tokyo?.input)}`)
  })

  it('h4. a request WITHOUT server tools still streams through /v1/chat/completions', async () => {
    // Pass-through fetch spy: records the URL the adapter called, then lets
    // the real request through.
    const realFetch = globalThis.fetch
    const urls: string[] = []
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      urls.push(String(input))
      return realFetch(input, init)
    }) as typeof fetch
    try {
      const provider = createProvider({ apiKey })
      const { events } = await timedCollect(
        'h4 chat-completions streaming',
        provider.chat({
          model: MODEL,
          messages: [{ role: 'user', content: 'What is 2+2? Answer with just the number.' }],
          stream: true,
          maxTokens: 512,
          thinking: LOW_THINKING,
        }),
      )
      expect(errorsOf(events)).toEqual([])
      expect(doneOf(events)).toBeDefined()
      expect(textOf(events)).toContain('4')
    } finally {
      globalThis.fetch = realFetch
    }
    // No server tools → the path is unchanged, byte for byte.
    expect(urls).toEqual(['https://api.minimax.io/v1/chat/completions'])
  })

  it('m1. a system-role message in `messages` is delivered on the chat-completions path', async () => {
    // Before the fix the adapter dropped this message silently and the model
    // answered the question — proof the instruction never reached it.
    const provider = createProvider({ apiKey })
    const { events } = await timedCollect(
      'm1 system-role message (chat completions)',
      provider.chat({
        model: MODEL,
        messages: [
          {
            role: 'system',
            content:
              'You are a test assistant. Whatever the user says, answer with exactly the single word PINEAPPLE and nothing else.',
          },
          { role: 'user', content: 'What is the capital of France?' },
        ],
        stream: true,
        maxTokens: 512,
        thinking: LOW_THINKING,
      }),
    )
    expect(errorsOf(events)).toEqual([])
    const reply = textOf(events)
    expect(reply.toUpperCase()).toContain('PINEAPPLE')
    console.info(`[minimax-live] m1 reply: ${JSON.stringify(reply)}`)
  })

  it('m2. a system-role message in `messages` is delivered on the Responses path (web search tool routes it there)', async () => {
    const provider = createProvider({ apiKey })
    const { events } = await timedCollect(
      'm2 system-role message (responses)',
      provider.chat({
        model: MODEL,
        messages: [
          {
            role: 'system',
            content:
              'You are a test assistant. Whatever the user says, answer with exactly the single word PINEAPPLE and nothing else.',
          },
          { role: 'user', content: 'What is the capital of France?' },
        ],
        serverTools: [WEB_SEARCH],
        stream: true,
        maxTokens: 512,
        thinking: LOW_THINKING,
      }),
    )
    expect(errorsOf(events)).toEqual([])
    const reply = textOf(events)
    expect(reply.toUpperCase()).toContain('PINEAPPLE')
    console.info(`[minimax-live] m2 reply: ${JSON.stringify(reply)}`)
  })
})
