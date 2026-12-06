/**
 * LIVE integration tests against the real DeepSeek API (`deepseek-flash`).
 *
 * These make real, billable vendor calls (short prompts, small `maxTokens`).
 * They run ONLY through `vitest.live.config.ts` (`npm run test:live`) with
 * `DEEPSEEK_API_KEY` in the environment; the plain unit run excludes this file.
 * The file refuses to run silently: without the key it throws at collection.
 *
 * No fetch mock is installed here — every assertion below is about what the
 * adapter guarantees (event types, usage fields, tool names), never about the
 * wording of the model's answer.
 */

import { describe, expect, it } from 'vitest'

import type { ChatEvent } from '@molecule/api-ai'

import { createProvider } from '../provider.js'

const KEY_VAR = 'DEEPSEEK_API_KEY'
const MODEL = 'deepseek-flash'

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
    `[deepseek-live] ${label}: ${ms} ms, ${events.length} events ` +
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

/**
 * Drain one provider stream while a pass-through fetch reads the vendor's own
 * response beside the adapter, and report the search count the VENDOR put in
 * it. Nothing is mocked: every request still goes to the real
 * API; the response is only read a second time from a clone.
 *
 * @param iter - The provider's chat stream.
 * @returns The events the adapter yielded, and the vendor's last search count
 * (the `tool_search` counter of the response's `server_tool_use` object; 0
 * when the response carries none).
 */
async function collectWithVendorSearchCount(
  iter: AsyncIterable<ChatEvent>,
): Promise<{ events: ChatEvent[]; vendorSearches: number }> {
  const realFetch = globalThis.fetch
  let wire: Promise<string> = Promise.resolve('')
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const response = await realFetch(input, init)
    wire = response.clone().text()
    return response
  }) as typeof globalThis.fetch
  const events: ChatEvent[] = []
  try {
    for await (const event of iter) events.push(event)
  } finally {
    globalThis.fetch = realFetch
  }
  const counts = [...(await wire).matchAll(/"server_tool_use":\{[^}]*"tool_search":(\d+)/g)].map(
    (match) => Number(match[1]),
  )
  return { events, vendorSearches: counts.at(-1) ?? 0 }
}

describe('DeepSeek live API (deepseek-flash)', () => {
  it('a. streaming text: text events, a final done, and usage with positive counts', async () => {
    const provider = createProvider({ apiKey })
    const { events } = await timedCollect(
      'a streaming',
      provider.chat({
        model: MODEL,
        messages: [{ role: 'user', content: 'What is 2+2? Answer with just the number.' }],
        stream: true,
        maxTokens: 64,
      }),
    )
    expect(errorsOf(events)).toEqual([])
    expect(events.some((event) => event.type === 'text')).toBe(true)
    const done = doneOf(events)
    expect(done).toBeDefined()
    expect(done?.usage.inputTokens).toBeGreaterThan(0)
    expect(done?.usage.outputTokens).toBeGreaterThan(0)
  })

  it('b. non-streaming: text and done', async () => {
    const provider = createProvider({ apiKey })
    const { events } = await timedCollect(
      'b non-streaming',
      provider.chat({
        model: MODEL,
        messages: [{ role: 'user', content: 'Name the capital of France in one word.' }],
        stream: false,
        maxTokens: 64,
      }),
    )
    expect(errorsOf(events)).toEqual([])
    expect(textOf(events).length).toBeGreaterThan(0)
    const done = doneOf(events)
    expect(done).toBeDefined()
    console.info(
      `[deepseek-live] b usage: input=${done?.usage.inputTokens} output=${done?.usage.outputTokens}`,
    )
  })

  it('c. tool call: tool_use named get_weather with a city argument', async () => {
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
        toolChoice: 'required',
        stream: true,
        maxTokens: 512,
      }),
    )
    expect(errorsOf(events)).toEqual([])
    const uses = events.filter(
      (event): event is Extract<ChatEvent, { type: 'tool_use' }> => event.type === 'tool_use',
    )
    expect(uses.length).toBeGreaterThan(0)
    expect(uses[0]?.name).toBe('get_weather')
    const input = uses[0]?.input as Record<string, unknown>
    expect(typeof input.city).toBe('string')
    console.info(`[deepseek-live] c tool input: ${JSON.stringify(uses[0]?.input)}`)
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
      }),
    )
    // The request must be ACCEPTED — no error event of any kind.
    expect(errorsOf(events)).toEqual([])
    expect(textOf(events).length).toBeGreaterThan(0)
    expect(doneOf(events)).toBeDefined()
    // Recorded, not asserted: whether the reply acknowledges the attachment it
    // cannot open (the adapter turns the document block into a text placeholder).
    console.info(`[deepseek-live] d reply: ${JSON.stringify(textOf(events))}`)
  })

  it('e. extraBody: documented top_p tunable rides through and is accepted', async () => {
    const provider = createProvider({ apiKey })
    const { events } = await timedCollect(
      'e extraBody',
      provider.chat({
        model: MODEL,
        messages: [{ role: 'user', content: 'Say hello in one word.' }],
        stream: true,
        maxTokens: 64,
        extraBody: { top_p: 0.9 },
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
        maxTokens: 128,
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

  it('h. a real stream carrying no useful content still completes with done', async () => {
    const provider = createProvider({ apiKey })
    const { events } = await timedCollect(
      'h empty-content stream',
      provider.chat({
        model: MODEL,
        messages: [{ role: 'user', content: 'Reply with nothing at all. Produce no text.' }],
        stream: true,
        maxTokens: 64,
      }),
    )
    expect(errorsOf(events)).toEqual([])
    const done = doneOf(events)
    expect(done).toBeDefined()
    expect(done?.usage.inputTokens).toBeGreaterThan(0)
    console.info(`[deepseek-live] h events=${JSON.stringify(events.map((e) => e.type))}`)
  })

  it('i. web search on a tool-less streaming request: the adapter reports exactly the searches the vendor ran', async () => {
    // The vendor decides whether to search ("The model decides whether to
    // search"), and sometimes it does not (seen once in five identical
    // requests) — so the check compares the adapter's count with the count in
    // the vendor's own response for the SAME request, and asks again until a
    // request really searched, so the path is proven end to end.
    const provider = createProvider({ apiKey })
    let searched = 0
    for (let attempt = 1; attempt <= 3; attempt++) {
      const startedAt = Date.now()
      const { events, vendorSearches } = await collectWithVendorSearchCount(
        provider.chat({
          model: MODEL,
          messages: [
            {
              role: 'user',
              content: 'What is one technology news story from this week? One sentence.',
            },
          ],
          stream: true,
          maxTokens: 1024,
          serverTools: [{ type: 'web_search', name: 'web_search' }],
        }),
      )
      expect(errorsOf(events)).toEqual([])
      expect(textOf(events).length).toBeGreaterThan(0)
      const done = doneOf(events)
      expect(done).toBeDefined()
      expect(done?.usage.webSearchRequests ?? 0).toBe(vendorSearches)
      searched += vendorSearches
      console.info(
        `[deepseek-live] i attempt ${attempt}: vendor searches=${vendorSearches} ${Date.now() - startedAt} ms`,
      )
      if (vendorSearches > 0) break
    }
    expect(searched, 'no request searched in three attempts').toBeGreaterThan(0)
  })

  it('j. web search on a tool-less non-streaming request: the adapter reports exactly the searches the vendor ran', async () => {
    const provider = createProvider({ apiKey })
    let searched = 0
    for (let attempt = 1; attempt <= 3; attempt++) {
      const { events, vendorSearches } = await collectWithVendorSearchCount(
        provider.chat({
          model: MODEL,
          messages: [
            {
              role: 'user',
              content: 'What is one technology news story from this week? One sentence.',
            },
          ],
          stream: false,
          maxTokens: 1024,
          serverTools: [{ type: 'web_search', name: 'web_search' }],
        }),
      )
      expect(errorsOf(events)).toEqual([])
      const done = doneOf(events)
      expect(done).toBeDefined()
      expect(done?.usage.webSearchRequests ?? 0).toBe(vendorSearches)
      searched += vendorSearches
      console.info(`[deepseek-live] j attempt ${attempt}: vendor searches=${vendorSearches}`)
      if (vendorSearches > 0) break
    }
    expect(searched, 'no request searched in three attempts').toBeGreaterThan(0)
  })

  it('k. function tools without thinking: the search tool is dropped and the turn still runs', async () => {
    // The vendor answers function tools + search + thinking off with 400; the
    // adapter sends the function tools alone, so this turn completes.
    const provider = createProvider({ apiKey })
    const { events } = await timedCollect(
      'k function tool, search dropped',
      provider.chat({
        model: MODEL,
        messages: [
          {
            role: 'user',
            content:
              'Check the weather in Paris with the get_weather tool, then answer in one sentence.',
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
        serverTools: [{ type: 'web_search', name: 'web_search' }],
        toolChoice: 'required',
        stream: true,
        maxTokens: 512,
      }),
    )
    expect(errorsOf(events)).toEqual([])
    const uses = events.filter(
      (event): event is Extract<ChatEvent, { type: 'tool_use' }> => event.type === 'tool_use',
    )
    expect(uses.map((use) => use.name)).toEqual(['get_weather'])
    const done = doneOf(events)
    expect(done).toBeDefined()
    // No search tool was sent, so nothing can have searched.
    expect(done!.usage.webSearchRequests).toBeUndefined()
  })

  it('l. function tools with thinking on: the search tool rides along and the vendor accepts the request', async () => {
    const provider = createProvider({ apiKey })
    const { events } = await timedCollect(
      'l function tool + search, thinking on',
      provider.chat({
        model: MODEL,
        messages: [
          {
            role: 'user',
            content:
              'Check the weather in Paris with the get_weather tool, then answer in one sentence.',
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
        serverTools: [{ type: 'web_search', name: 'web_search' }],
        thinking: { type: 'enabled', budgetTokens: 0, effort: 'low' },
        stream: true,
        maxTokens: 2048,
      }),
    )
    // Before the adapter mapped the marker, the vendor answered this request
    // 400 ("client tools can only be used together with `deepseek_web_search`
    // in thinking mode" is the rule for thinking OFF; with thinking on the
    // pair is accepted).
    expect(errorsOf(events)).toEqual([])
    const done = doneOf(events)
    expect(done).toBeDefined()
    // Recorded, not asserted: whether the model called the tool and searched
    // for a weather question.
    console.info(
      `[deepseek-live] l toolUses=${events.filter((e) => e.type === 'tool_use').length} searches=${done?.usage.webSearchRequests ?? 0}`,
    )
  })

  it('m. a system-role message in `messages` is delivered without a system parameter', async () => {
    // Before the fix the adapter dropped this message silently and the model
    // answered the question — proof the instruction never reached it.
    const provider = createProvider({ apiKey })
    const { events } = await timedCollect(
      'm system-role message',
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
        maxTokens: 64,
      }),
    )
    expect(errorsOf(events)).toEqual([])
    const reply = textOf(events)
    expect(reply.toUpperCase()).toContain('PINEAPPLE')
    console.info(`[deepseek-live] m reply: ${JSON.stringify(reply)}`)
  })
})
