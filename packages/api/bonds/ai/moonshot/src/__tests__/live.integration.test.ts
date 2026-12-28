/**
 * LIVE integration tests against the real Moonshot API (`kimi-k3.1-pro`, and
 * `kimi-k3.2-flash` in the last block).
 *
 * These make real, billable vendor calls (short prompts, small `maxTokens`).
 * They run ONLY through `vitest.live.config.ts` (`npm run test:live`) with
 * `MOONSHOT_API_KEY` in the environment; the plain unit run excludes this file.
 * The file refuses to run silently: without the key it throws at collection.
 *
 * K3.1 thinking is always on upstream (reasoning_effort low|high|max, default
 * max), so every call resolves `thinking.effort: 'low'` — the vendor-documented
 * cheapest depth — to keep the live run fast and cheap. Temperature is never
 * sent: the vendor fixes it at 1.0 and rejects any other value.
 *
 * No fetch mock is installed here — every assertion below is about what the
 * adapter guarantees (event types, usage fields, tool names and their order),
 * never about the wording of the model's answer.
 */

import { describe, expect, it } from 'vitest'

import type { ChatEvent, ChatMessage, ChatParams } from '@molecule/api-ai'

import { createProvider } from '../provider.js'

const KEY_VAR = 'MOONSHOT_API_KEY'
const MODEL = 'kimi-k3.1-pro'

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

/** The vendor-documented cheapest reasoning depth for kimi-k3.1-pro. */
const LOW_THINKING = { type: 'enabled' as const, budgetTokens: 8_000, effort: 'low' }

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
    `[moonshot-live] ${label}: ${ms} ms, ${events.length} events ` +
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

describe('Moonshot live API (kimi-k3.1-pro)', () => {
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
      `[moonshot-live] a usage: input=${done?.usage.inputTokens} output=${done?.usage.outputTokens} reasoning=${done?.usage.reasoningOutputTokens}`,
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
      `[moonshot-live] b usage: input=${done?.usage.inputTokens} output=${done?.usage.outputTokens}`,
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
        // tool_choice 'required' is documented as supported for kimi-k3.1-pro.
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
    console.info(`[moonshot-live] c tool input: ${JSON.stringify(use.input)}`)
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
    console.info(`[moonshot-live] d reply: ${JSON.stringify(textOf(events))}`)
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
        // kimi-k3.1-pro documents reasoning_effort low|high|max (default max).
        // Sent here through extraBody, without the bond's own thinking block,
        // so the value on the wire is the caller's extraBody alone.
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
// Responses path (server-side web search). Server tools route the request to
// `/v1/responses` on the official host — see src/responses.ts. The vendor
// bills each executed search; whether the model searches stays the model's
// choice, so the search count is recorded and asserted only when reported.
// ---------------------------------------------------------------------------

const SEARCH_SERVER_TOOL = [{ type: 'web_search', name: 'web_search' }]

/** A function tool for the live checks (the test plays its executor). */
const LIVE_WEATHER_TOOL = {
  name: 'get_weather',
  description: 'Get the current weather for a city.',
  parameters: {
    type: 'object',
    properties: { city: { type: 'string', description: 'City name' } },
    required: ['city'],
  },
  execute: async () => ({ temperatureC: 18, condition: 'sunny' }),
}

const NEWS_PROMPT =
  'Use web search to find one top technology news headline from today (2026-12-06), then state it in one sentence.'

/**
 * Send one search-bearing STREAMING turn and report how many searches the
 * vendor ran for it (0 when it ran none). The turn itself must come back clean.
 *
 * @param label - Short check name for the log line.
 * @param params - The chat parameters (`stream` is forced on).
 * @returns The drained events and the search count.
 */
async function searchedTurn(
  label: string,
  params: ChatParams,
): Promise<{ events: ChatEvent[]; searches: number }> {
  const { events } = await timedCollect(
    label,
    createProvider({ apiKey }).chat({ ...params, stream: true }),
  )
  expect(errorsOf(events), label).toEqual([])
  expect(doneOf(events), label).toBeDefined()
  return { events, searches: doneOf(events)?.usage.webSearchRequests ?? 0 }
}

/**
 * How many searches ran in a search-bearing streaming turn, sending it a
 * second time when the model chose not to search the first.
 *
 * Whether the model searches stays its choice, so one searched turn is accepted
 * out of two sends. A model that never searched here would be advertising a
 * tool it does not use: that is what the catalog's `webSearchToolType` promises,
 * and it is what broke silently until 2026-12-28, when a string message still
 * went out as a bare `content` string and no turn searched (see
 * `formatResponsesInput`).
 *
 * @param label - Short check name for the log line.
 * @param params - The chat parameters, without the user prompt.
 * @param prompt - The user message.
 * @returns The searches of the first send that searched (0 when none did).
 */
async function expectLiveSearch(
  label: string,
  params: Omit<ChatParams, 'messages'>,
  prompt: string,
): Promise<number> {
  let searches = 0
  for (let attempt = 1; attempt <= 2 && searches === 0; attempt++) {
    ;({ searches } = await searchedTurn(`${label} (attempt ${attempt})`, {
      ...params,
      messages: [{ role: 'user', content: prompt }],
    }))
  }
  return searches
}

describe('Moonshot live API — Responses path (server-side web search)', () => {
  it('h1. streaming search + function tool: a real search runs beside the function tool', async () => {
    const searches = await expectLiveSearch(
      'h1 responses streaming search',
      {
        model: MODEL,
        tools: [LIVE_WEATHER_TOOL],
        serverTools: SEARCH_SERVER_TOOL,
        maxTokens: 2048,
        thinking: LOW_THINKING,
      },
      `${NEWS_PROMPT} Then call the get_weather tool for Paris.`,
    )
    // The vendor reports searches as web_search_call items (its billing unit
    // — the usage object itself carries no count field).
    expect(searches).toBeGreaterThanOrEqual(1)
  })

  it('h2. non-streaming search + function tool: no error, a done, search count recorded', async () => {
    const provider = createProvider({ apiKey })
    const { events, ms } = await timedCollect(
      'h2 responses non-streaming search',
      provider.chat({
        model: MODEL,
        messages: [{ role: 'user', content: NEWS_PROMPT }],
        tools: [LIVE_WEATHER_TOOL],
        serverTools: SEARCH_SERVER_TOOL,
        stream: false,
        maxTokens: 2048,
        thinking: LOW_THINKING,
      }),
    )
    expect(errorsOf(events)).toEqual([])
    const done = doneOf(events)
    expect(done).toBeDefined()
    if (done?.usage.webSearchRequests !== undefined) {
      expect(done.usage.webSearchRequests).toBeGreaterThanOrEqual(1)
    }
    console.info(`[moonshot-live] h2 usage: ${JSON.stringify(done?.usage)} (${ms} ms)`)
  })

  it('h3. two-turn tool conversation on the Responses path: results land, final text, no identical-call loop', async () => {
    const provider = createProvider({ apiKey })
    /** The name+input pair of a tool_use event (the loop signature). */
    const callKey = (event: ToolUseEvent): string => `${event.name}:${JSON.stringify(event.input)}`
    const seenCalls: string[] = []
    const turn2Messages = (calls: Array<{ use: ToolUseEvent; result: string }>): ChatMessage[] => [
      {
        role: 'user',
        content:
          'Use web search to find one top technology news headline from today (2026-12-06). Then call the get_weather tool for Paris. Stop after the tool call.',
      },
      ...calls.flatMap(({ use, result }) => [
        {
          role: 'assistant' as const,
          content: [
            {
              type: 'tool_use' as const,
              id: use.id,
              name: use.name,
              input: use.input,
              ...(use.signature ? { signature: use.signature } : {}),
            },
          ],
        },
        {
          role: 'user' as const,
          content: [
            {
              type: 'tool_result' as const,
              tool_use_id: use.id,
              content: result,
            },
          ],
        },
      ]),
    ]

    // Turn 1: the model calls the tool.
    const turn1 = await timedCollect(
      'h3 t1',
      provider.chat({
        model: MODEL,
        messages: [
          {
            role: 'user',
            content:
              'Use web search to find one top technology news headline from today (2026-12-06). Then call the get_weather tool for Paris. Stop after the tool call.',
          },
        ],
        tools: [LIVE_WEATHER_TOOL],
        serverTools: SEARCH_SERVER_TOOL,
        stream: true,
        maxTokens: 2048,
        thinking: LOW_THINKING,
      }),
    )
    expect(errorsOf(turn1.events)).toEqual([])
    const firstUse = turn1.events.find((event): event is ToolUseEvent => event.type === 'tool_use')
    expect(firstUse).toBeDefined()
    expect(firstUse?.name).toBe('get_weather')
    seenCalls.push(callKey(firstUse!))
    console.info(
      `[moonshot-live] h3 t1 call: ${callKey(firstUse!)} sig=${firstUse!.signature ? 'present' : 'MISSING'}`,
    )

    // Turn 2 (first follow-up): the tool result is replayed with the tool
    // call's signature — the stateless replay that keeps the model from
    // re-issuing the same call (verified live 2026-12-06: without it the
    // model re-issued the call; with it the final answer came back). The
    // result text asks for the answer so the model concludes instead of
    // reaching for the tool again (which stays LEGAL here as long as the
    // call is not an identical repeat — that one is the loop signature).
    const RESULT_1 =
      'Paris weather: Sunny, 18C. Answer now in one short sentence using this result.'
    let turn2Sends = 0
    const sendTurn2 = async () => {
      turn2Sends++
      const run = await timedCollect(
        `h3 t2 (send ${turn2Sends})`,
        provider.chat({
          model: MODEL,
          messages: turn2Messages([{ use: firstUse!, result: RESULT_1 }]),
          tools: [LIVE_WEATHER_TOOL],
          serverTools: SEARCH_SERVER_TOOL,
          stream: true,
          maxTokens: 2048,
          thinking: LOW_THINKING,
        }),
      )
      expect(errorsOf(run.events)).toEqual([])
      expect(doneOf(run.events)).toBeDefined()
      return run
    }
    // The loop signature: a name+input IDENTICAL to an earlier call. A
    // different call (e.g. a refined city) is model choice, not the loop.
    const repeatedCall = (events: ChatEvent[]): ToolUseEvent | undefined =>
      events.find(
        (event): event is ToolUseEvent =>
          event.type === 'tool_use' && seenCalls.includes(callKey(event)),
      )
    // The model repeats its own call on about one turn in six (1 of 6 sends,
    // 2026-12-28): that is the model's turn, not a failed replay, which
    // repeats on EVERY send (live 2026-12-06, without the reasoning items).
    // One repeat is tolerated by sending the turn once more; a second fails.
    let turn2 = await sendTurn2()
    let repeatIn2 = repeatedCall(turn2.events)
    if (repeatIn2) {
      console.info('[moonshot-live] h3 t2 repeated an earlier call; sending the turn once more')
      turn2 = await sendTurn2()
      repeatIn2 = repeatedCall(turn2.events)
    }
    let answerText = textOf(turn2.events)
    const secondUse = turn2.events.find(
      (event): event is ToolUseEvent =>
        event.type === 'tool_use' && !seenCalls.includes(callKey(event)),
    )
    expect(repeatIn2).toBeUndefined()
    if (secondUse) {
      seenCalls.push(callKey(secondUse))
      console.info(`[moonshot-live] h3 t2 made a NEW distinct call: ${callKey(secondUse)}`)
    }

    // Turn 3 (second follow-up): either a plain follow-up question (turn 2
    // already answered) or the second result replayed; either way the model
    // must answer with text and never re-issue an identical call.
    const history: ChatMessage[] = secondUse
      ? turn2Messages([
          { use: firstUse!, result: RESULT_1 },
          {
            use: secondUse,
            result:
              'Paris weather: Sunny, 18C, light wind. Answer now in one short sentence using this result.',
          },
        ])
      : [
          ...turn2Messages([{ use: firstUse!, result: RESULT_1 }]),
          { role: 'assistant', content: [{ type: 'text', text: answerText }] },
          {
            role: 'user',
            content:
              'Now answer in one short sentence combining the headline and the Paris weather.',
          },
        ]
    const turn3 = await timedCollect(
      'h3 t3',
      provider.chat({
        model: MODEL,
        messages: history,
        tools: [LIVE_WEATHER_TOOL],
        serverTools: SEARCH_SERVER_TOOL,
        stream: true,
        maxTokens: 2048,
        thinking: LOW_THINKING,
      }),
    )
    expect(errorsOf(turn3.events)).toEqual([])
    expect(doneOf(turn3.events)).toBeDefined()
    // Recorded, not asserted: whether turn 3 re-issues the first call. Two
    // turns after the tool result that is the model's choice, not the replay
    // loop: measured live 2026-12-06 against the raw API, this same history
    // drew an identical call in 1 of 5 runs with the adapter's replay shape,
    // and in 2 of 5 and 3 of 5 with the vendor's own reasoning and message
    // items replayed verbatim. The loop the signature replay exists for is the
    // re-call on the turn right after the tool result (asserted above).
    const repeatIn3 = turn3.events.some(
      (event): event is ToolUseEvent =>
        event.type === 'tool_use' && seenCalls.includes(callKey(event)),
    )
    if (!answerText) {
      answerText = textOf(turn3.events)
    }
    // The two follow-ups must land on a final text answer.
    expect(answerText.length).toBeGreaterThan(0)
    console.info(`[moonshot-live] h3 turn 3 re-issued the first call: ${repeatIn3}`)
    console.info(
      `[moonshot-live] h3 final text: ${JSON.stringify(answerText).slice(0, 200)} | ` +
        `t3 text: ${JSON.stringify(textOf(turn3.events)).slice(0, 200)}`,
    )
  })

  it('h4. a request WITHOUT server tools still streams through /v1/chat/completions', async () => {
    // The adapter must keep serving plain requests on the existing transport.
    // The URL is captured by wrapping fetch (the real fetch still runs).
    const realFetch = globalThis.fetch
    const urls: string[] = []
    globalThis.fetch = async (input, init) => {
      urls.push(String(input))
      return realFetch(input, init)
    }
    try {
      const provider = createProvider({ apiKey })
      const { events } = await timedCollect(
        'h4 plain chat-completions streaming',
        provider.chat({
          model: MODEL,
          messages: [{ role: 'user', content: 'What is 2+2? Answer with just the number.' }],
          stream: true,
          maxTokens: 256,
          thinking: LOW_THINKING,
        }),
      )
      expect(errorsOf(events)).toEqual([])
      expect(doneOf(events)).toBeDefined()
    } finally {
      globalThis.fetch = realFetch
    }
    expect(urls[0]).toBe('https://api.moonshot.ai/v1/chat/completions')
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
        maxTokens: 256,
        thinking: LOW_THINKING,
      }),
    )
    expect(errorsOf(events)).toEqual([])
    const reply = textOf(events)
    expect(reply.toUpperCase()).toContain('PINEAPPLE')
    console.info(`[moonshot-live] m1 reply: ${JSON.stringify(reply)}`)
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
        serverTools: SEARCH_SERVER_TOOL,
        stream: true,
        maxTokens: 512,
        thinking: LOW_THINKING,
      }),
    )
    expect(errorsOf(events)).toEqual([])
    const reply = textOf(events)
    expect(reply.toUpperCase()).toContain('PINEAPPLE')
    console.info(`[moonshot-live] m2 reply: ${JSON.stringify(reply)}`)
  })
})

// ---------------------------------------------------------------------------
// kimi-k3.2-flash (catalog add 2026-12-28): the first Kimi id with five
// reasoning_effort levels, and the catalog flags its web search. These prove
// through the bond what that catalog entry rests on. K3.2 Flash always thinks
// (upstream default max), so every call names an effort.
// ---------------------------------------------------------------------------

const FLASH_MODEL = 'kimi-k3.2-flash'
const FLASH_NEWS_PROMPT =
  'Use web search to find one top technology news headline from today. State it in one sentence.'

describe('Moonshot live API (kimi-k3.2-flash)', () => {
  it('k1. a real search runs beside a function tool on a streaming request', async () => {
    // The catalog sets `webSearchToolType` only for a model whose search ran
    // live beside a function tool on a stream.
    const searches = await expectLiveSearch(
      'k1 flash streaming search',
      {
        model: FLASH_MODEL,
        tools: [LIVE_WEATHER_TOOL],
        serverTools: SEARCH_SERVER_TOOL,
        maxTokens: 2048,
        thinking: LOW_THINKING,
      },
      FLASH_NEWS_PROMPT,
    )
    expect(searches).toBeGreaterThanOrEqual(1)
  })

  it.each(['medium', 'xhigh'])(
    'k2. reasoning_effort %s is served on chat completions and beside a search',
    async (effort) => {
      // The two levels K3.2 Flash adds to the K3 series. The endpoint answers
      // an undocumented level with HTTP 200 and ignores it, so this proves only
      // that each level is accepted on both transports; that the bond SENDS it
      // is asserted on the request bodies in provider.test.ts and responses.test.ts.
      const provider = createProvider({ apiKey })
      const thinking = { type: 'enabled' as const, budgetTokens: 8_000, effort }
      const run = (label: string, serverTools?: typeof SEARCH_SERVER_TOOL): Promise<ChatEvent[]> =>
        timedCollect(
          `k2 flash ${effort} (${label})`,
          provider.chat({
            model: FLASH_MODEL,
            messages: [{ role: 'user', content: 'What is 2+2? Answer with just the number.' }],
            tools: [LIVE_WEATHER_TOOL],
            ...(serverTools ? { serverTools } : {}),
            stream: true,
            maxTokens: 1024,
            thinking,
          }),
        ).then((run) => run.events)
      for (const [label, events] of [
        ['chat completions', await run('chat completions')],
        ['responses + search', await run('responses + search', SEARCH_SERVER_TOOL)],
      ] as const) {
        expect(errorsOf(events), `${effort} ${label}`).toEqual([])
        const done = doneOf(events)
        expect(done, `${effort} ${label}`).toBeDefined()
        expect(done?.usage.outputTokens, `${effort} ${label}`).toBeGreaterThan(0)
      }
    },
  )
})
