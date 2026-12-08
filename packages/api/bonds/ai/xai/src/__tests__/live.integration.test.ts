/**
 * LIVE integration tests — real calls against the real xAI API, no fetch mocks.
 *
 * These NEVER run in the plain unit suite (`vitest.config.ts` excludes this
 * file). They run only through `vitest.live.config.ts`:
 *
 *     npm run test:live          # requires XAI_API_KEY in the environment
 *
 * Every assertion targets what the ADAPTER guarantees, never the content of a
 * model's answer (nondeterministic). Model replies are only logged.
 *
 * @module
 */

import { crc32, deflateSync } from 'node:zlib'

import { beforeAll, describe, expect, it } from 'vitest'

import type { ChatEvent, ChatParams } from '@molecule/api-ai'

import { createProvider } from '../provider.js'

const KEY_VAR = 'XAI_API_KEY'
const MODEL = 'grok-4.7'
// grok-4.7 reasons by default (effort `high`) — pin `low` so short checks stay
// fast and cheap instead of burning the cap on reasoning.
const THINK_LOW = { type: 'enabled', budgetTokens: 1_000, effort: 'low' } as const

const WEATHER_TOOL = {
  name: 'get_weather',
  description: 'Get the current weather for a city',
  parameters: {
    type: 'object',
    properties: { city: { type: 'string' } },
    required: ['city'],
  },
} as const

// xAI rejects images below 8px per side / 512 total pixels, so the attachment
// check uses a 64x64 PNG — the smallest real image that clears the vendor's
// documented floor (a 1x1 image would test that vendor limit, not the adapter).
const PNG_SIZE = 64

beforeAll(() => {
  if (!process.env[KEY_VAR]) {
    throw new Error(
      `Live integration tests call the real xAI API and require ${KEY_VAR} to be set in the environment. Set it in this shell's environment and re-run: npm run test:live`,
    )
  }
})

/**
 * Minimal valid truecolor PNG of `width` x `height` pixels, every pixel the
 * same shade — real image bytes without any dependency.
 *
 * @param width - Image width in pixels.
 * @param height - Image height in pixels.
 * @returns The PNG file bytes.
 */
function makePng(width: number, height: number): Buffer {
  const chunk = (type: string, data: Buffer): Buffer => {
    const head = Buffer.alloc(4)
    head.writeUInt32BE(data.length)
    const name = Buffer.from(type, 'ascii')
    const crc = Buffer.alloc(4)
    crc.writeUInt32BE(crc32(Buffer.concat([name, data])))
    return Buffer.concat([head, name, data, crc])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 2 // color type: truecolor
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(width * 3, 180)])
  const raw = Buffer.alloc(height * row.length)
  for (let y = 0; y < height; y++) row.copy(raw, y * row.length)
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

/** Drain a chat stream into an event array, keeping order. */
async function drain(stream: AsyncIterable<ChatEvent>): Promise<ChatEvent[]> {
  const events: ChatEvent[] = []
  for await (const event of stream) events.push(event)
  return events
}

/**
 * Fail loudly if the stream carried an error event (with its message, which is
 * the adapter's client-facing text).
 *
 * @param events - The collected events.
 */
function expectNoError(events: ChatEvent[]): void {
  const error = events.find((event) => event.type === 'error')
  expect(error).toBeUndefined()
}

/**
 * Time a call and report the round trip.
 *
 * @param label - Name to log.
 * @param run - The call to time.
 * @returns Whatever the call returned.
 */
async function timed<T>(label: string, run: () => Promise<T>): Promise<T> {
  const startedAt = Date.now()
  const value = await run()
  console.log(`${label}: ${Date.now() - startedAt}ms`)
  return value
}

/** All text of a stream, joined (for logging excerpts only). */
function textOf(events: ChatEvent[]): string {
  return events
    .filter((event) => event.type === 'text')
    .map((event) => (event.type === 'text' ? event.content : ''))
    .join('')
}

const provider = createProvider({ apiKey: process.env[KEY_VAR] })

describe('xAI live integration (real API)', () => {
  it('streams text, then done, with token usage (check a)', async () => {
    const events = await timed('check a round-trip', () =>
      drain(
        provider.chat({
          model: MODEL,
          messages: [{ role: 'user', content: 'Reply with exactly one word: ready' }],
          stream: true,
          maxTokens: 64,
          thinking: THINK_LOW,
        }),
      ),
    )
    expectNoError(events)
    expect(events.filter((event) => event.type === 'text').length).toBeGreaterThan(0)
    const last = events[events.length - 1]!
    expect(last.type).toBe('done')
    if (last.type !== 'done') return
    console.log('check a usage:', JSON.stringify(last.usage))
    expect(last.usage.inputTokens).toBeGreaterThan(0)
    expect(last.usage.outputTokens).toBeGreaterThan(0)
  })

  it('answers a non-streaming call with text and done (check b)', async () => {
    const events = await timed('check b round-trip', () =>
      drain(
        provider.chat({
          model: MODEL,
          messages: [{ role: 'user', content: 'Reply with exactly one word: ok' }],
          stream: false,
          maxTokens: 64,
          thinking: THINK_LOW,
        }),
      ),
    )
    expectNoError(events)
    expect(events.some((event) => event.type === 'text')).toBe(true)
    expect(events.some((event) => event.type === 'done')).toBe(true)
    const done = events.find((event) => event.type === 'done')
    if (done?.type === 'done') console.log('check b usage:', JSON.stringify(done.usage))
  })

  it('emits tool_use_start before tool_use with parsed input (check c)', async () => {
    const events = await timed('check c round-trip', () =>
      drain(
        provider.chat({
          model: MODEL,
          messages: [
            {
              role: 'user',
              content: "What's the weather in Tokyo right now? Use the get_weather tool.",
            },
          ],
          tools: [
            {
              name: 'get_weather',
              description: 'Get the current weather for a city',
              parameters: {
                type: 'object',
                properties: { city: { type: 'string' } },
                required: ['city'],
              },
            },
          ],
          stream: true,
          maxTokens: 128,
          thinking: THINK_LOW,
        }),
      ),
    )
    expectNoError(events)
    const startIndex = events.findIndex((event) => event.type === 'tool_use_start')
    const useIndex = events.findIndex((event) => event.type === 'tool_use')
    expect(startIndex).toBeGreaterThanOrEqual(0)
    expect(useIndex).toBeGreaterThan(startIndex)
    const use = events[useIndex]
    if (use?.type !== 'tool_use') return
    expect(use.name).toBe('get_weather')
    expect(typeof use.input).toBe('object')
    expect((use.input as { city?: unknown }).city).toBeTruthy()
    console.log('check c tool input:', JSON.stringify(use.input))
  })

  it('accepts a document attachment plus a real image and replies with text (check d)', async () => {
    const events = await timed('check d round-trip', () =>
      drain(
        provider.chat({
          model: MODEL,
          messages: [
            {
              role: 'user',
              content: [
                {
                  type: 'text',
                  text: 'I attached a document and an image. In one short sentence, say what you received.',
                },
                {
                  type: 'document',
                  mediaType: 'application/pdf',
                  filename: 'tiny.pdf',
                  data: Buffer.from(
                    '%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF',
                  ).toString('base64'),
                },
                {
                  type: 'image',
                  mediaType: 'image/png',
                  data: makePng(PNG_SIZE, PNG_SIZE).toString('base64'),
                },
              ],
            },
          ],
          stream: true,
          maxTokens: 128,
          thinking: THINK_LOW,
        }),
      ),
    )
    expectNoError(events)
    expect(events.some((event) => event.type === 'text')).toBe(true)
    const reply = textOf(events)
    // Record (never assert): whether the model says it cannot open the attachment.
    const declined = /not supported|cannot open|can't open|unable to (open|read)|couldn't/i.test(
      reply,
    )
    console.log('check d reply excerpt:', JSON.stringify(reply.slice(0, 200)))
    console.log('check d reply acknowledges an unopenable attachment:', declined)
  })

  it('accepts extraBody with a documented tunable (top_p) (check e)', async () => {
    const events = await timed('check e round-trip', () =>
      drain(
        provider.chat({
          model: MODEL,
          messages: [{ role: 'user', content: 'Reply with exactly one word: sure' }],
          stream: true,
          maxTokens: 64,
          thinking: THINK_LOW,
          extraBody: { top_p: 0.9 },
        }),
      ),
    )
    expectNoError(events)
    expect(events.some((event) => event.type === 'done')).toBe(true)
  })

  it('answers a transport failure with exactly one apiError event, no throw (check f)', async () => {
    const dead = createProvider({
      apiKey: process.env[KEY_VAR],
      baseUrl: 'https://nonexistent-host.invalid/v1',
    })
    const events = await timed('check f round-trip', () =>
      drain(
        dead.chat({
          model: MODEL,
          messages: [{ role: 'user', content: 'hello' }],
          stream: true,
          maxTokens: 16,
        }),
      ),
    )
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ type: 'error', errorKey: 'ai.error.apiError' })
  })

  it('throws the caller abort reason when aborted mid-stream and settles afterwards (check g)', async () => {
    const controller = new AbortController()
    const reason = new Error('caller gave up')
    const stream = provider.chat({
      model: MODEL,
      messages: [{ role: 'user', content: 'Count from 1 to 60, one number per line.' }],
      stream: true,
      maxTokens: 300,
      thinking: THINK_LOW,
      signal: controller.signal,
    })
    const iterator = stream[Symbol.asyncIterator]()
    // One manual iteration throughout: breaking a `for await` would call
    // `return()` on the generator and close it, ending the stream politely
    // instead of aborting it.
    const first = await iterator.next()
    expect(first.done).toBe(false)
    const firstEvent = first.value
    console.log('check g first event:', JSON.stringify(firstEvent))
    controller.abort(reason)
    let thrown: unknown
    const rest: ChatEvent[] = []
    try {
      while (true) {
        const { done, value } = await iterator.next()
        if (done) break
        rest.push(value)
      }
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBe(reason)
    console.log('check g: aborted after first event,', rest.length, 'further events consumed')
    // The process must not hang: the generator settled above and timers still run.
    await new Promise((resolve) => setTimeout(resolve, 100))
  })

  it('streams a function tool + web_search through /v1/responses with no error and a metered search (check h1)', async () => {
    // Verified live 2026-12-06: the Responses endpoint serves web search next
    // to function tools and streaming. The adapter must surface it: no error
    // event, a `done`, and the vendor's own search count (its
    // `usage.server_side_tool_usage_details.web_search_calls`) on
    // `usage.webSearchRequests`.
    const events = await timed('check h1 round-trip', () =>
      drain(
        provider.chat({
          model: MODEL,
          messages: [
            {
              role: 'user',
              content:
                'Today is December 6, 2026. Name one notable AI or technology news story from the past few days and the publication that reported it. One sentence.',
            },
          ],
          tools: [WEATHER_TOOL],
          serverTools: [{ type: 'web_search', name: 'web_search' }],
          stream: true,
          maxTokens: 500,
          thinking: THINK_LOW,
        }),
      ),
    )
    expectNoError(events)
    const done = events.find((event) => event.type === 'done')
    expect(done).toBeDefined()
    if (done?.type !== 'done') return
    console.log('check h1 usage:', JSON.stringify(done.usage))
    console.log('check h1 endpoint:', done.provider?.endpoint)
    expect(done.provider?.endpoint).toBe('https://api.x.ai/v1/responses')
    expect(done.usage.webSearchRequests).toBeGreaterThanOrEqual(1)
    // A search starting mid-stream emits a usage snapshot so a cut turn still
    // meters the billed search.
    expect(events.some((event) => event.type === 'usage')).toBe(true)
  })

  it('answers a NON-streaming function tool + web_search request with usage and no error (check h2)', async () => {
    const events = await timed('check h2 round-trip', () =>
      drain(
        provider.chat({
          model: MODEL,
          messages: [
            {
              role: 'user',
              content:
                'Today is December 6, 2026. Name one notable AI or technology news story from the past few days and the publication that reported it. One sentence.',
            },
          ],
          tools: [WEATHER_TOOL],
          serverTools: [{ type: 'web_search', name: 'web_search' }],
          stream: false,
          maxTokens: 500,
          thinking: THINK_LOW,
        }),
      ),
    )
    expectNoError(events)
    const done = events.find((event) => event.type === 'done')
    expect(done).toBeDefined()
    if (done?.type !== 'done') return
    console.log('check h2 usage:', JSON.stringify(done.usage))
    expect(done.usage.webSearchRequests).toBeGreaterThanOrEqual(1)
  })

  it('runs a two-turn tool conversation on the Responses path without a repeated-call loop (check h3)', async () => {
    // Stateless statefulness: the whole conversation is replayed each turn as
    // `input`. The prior tool call rides a `function_call` item (with its
    // replay signature carrying the reasoning + search items that preceded it),
    // the result a `function_call_output`. Verified live 2026-12-06: without
    // the replayed items the model re-runs the search on the follow-up (an
    // extra billed call); with them it does not, and no turn re-issues an
    // identical tool call.
    const NEWS_PROMPT =
      'Two things, briefly: use the get_weather tool for Tokyo and report it, and name one notable AI news story from the past few days with the publication that reported it.'
    const turn1 = await timed('check h3 turn 1', () =>
      drain(
        provider.chat({
          model: MODEL,
          messages: [{ role: 'user', content: NEWS_PROMPT }],
          tools: [WEATHER_TOOL],
          serverTools: [{ type: 'web_search', name: 'web_search' }],
          stream: true,
          maxTokens: 600,
          thinking: THINK_LOW,
        }),
      ),
    )
    expectNoError(turn1)
    const use = turn1.find((event) => event.type === 'tool_use')
    expect(use?.type).toBe('tool_use')
    if (use?.type !== 'tool_use') return
    console.log('check h3 turn-1 tool call:', JSON.stringify({ id: use.id, name: use.name }))

    const toolHistory = [
      {
        role: 'assistant' as const,
        content: [
          {
            type: 'tool_use' as const,
            id: use.id,
            name: use.name,
            input: use.input,
            // The provider-opaque replay token (reasoning + search items).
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
            content: JSON.stringify({ temperature_c: 18, condition: 'Partly cloudy' }),
          },
        ],
      },
    ]

    // Follow-up 1: the tool result, expecting a final answer that uses it.
    const turn2 = await timed('check h3 turn 2', () =>
      drain(
        provider.chat({
          model: MODEL,
          messages: [{ role: 'user', content: NEWS_PROMPT }, ...toolHistory],
          tools: [WEATHER_TOOL],
          serverTools: [{ type: 'web_search', name: 'web_search' }],
          stream: true,
          maxTokens: 400,
          thinking: THINK_LOW,
        }),
      ),
    )
    expectNoError(turn2)
    const finalText = textOf(turn2)
    console.log('check h3 turn-2 text excerpt:', JSON.stringify(finalText.slice(0, 160)))
    expect(finalText.length).toBeGreaterThan(0)
    // No repeated identical tool call: the follow-up must not re-issue the
    // same call the model already made.
    for (const event of turn2) {
      if (event.type === 'tool_use') expect(event.id).not.toBe(use.id)
    }

    // Follow-up 2: the final answer joins the history and a new question —
    // still no error and still no identical re-call.
    const turn2Use = turn2.find((event) => event.type === 'tool_use')
    const turn3 = await timed('check h3 turn 3', () =>
      drain(
        provider.chat({
          model: MODEL,
          messages: [
            { role: 'user', content: NEWS_PROMPT },
            ...toolHistory,
            ...(turn2Use?.type === 'tool_use'
              ? [
                  {
                    role: 'assistant' as const,
                    content: [
                      {
                        type: 'tool_use' as const,
                        id: turn2Use.id,
                        name: turn2Use.name,
                        input: turn2Use.input,
                        ...(turn2Use.signature ? { signature: turn2Use.signature } : {}),
                      },
                    ],
                  },
                  {
                    role: 'user' as const,
                    content: [
                      {
                        type: 'tool_result' as const,
                        tool_use_id: turn2Use.id,
                        content: JSON.stringify({ temperature_c: 12, condition: 'Light rain' }),
                      },
                    ],
                  },
                ]
              : []),
            { role: 'user', content: 'Now the same for Paris, one short line.' },
          ],
          tools: [WEATHER_TOOL],
          serverTools: [{ type: 'web_search', name: 'web_search' }],
          stream: true,
          maxTokens: 400,
          thinking: THINK_LOW,
        }),
      ),
    )
    expectNoError(turn3)
    for (const event of turn3) {
      if (event.type === 'tool_use') {
        expect(event.id).not.toBe(use.id)
        if (turn2Use?.type === 'tool_use') expect(event.id).not.toBe(turn2Use.id)
      }
    }
    const turn3Done = turn3.find((event) => event.type === 'done')
    if (turn3Done?.type === 'done') {
      console.log('check h3 turn-3 usage:', JSON.stringify(turn3Done.usage))
    }
  })

  it('still streams a request WITHOUT server tools through /v1/chat/completions (check h4)', async () => {
    // The Responses path is reserved for server tools: everything else keeps
    // the legacy chat-completions request, byte for byte. Assert the URL the
    // adapter actually called (via a recording wrapper around real fetch).
    const urls: string[] = []
    const original = globalThis.fetch
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      urls.push(
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url,
      )
      return original(input, init)
    }) as typeof fetch
    try {
      const events = await timed('check h4 round-trip', () =>
        drain(
          provider.chat({
            model: MODEL,
            messages: [{ role: 'user', content: 'Reply with exactly one word: ready' }],
            stream: true,
            maxTokens: 64,
            thinking: THINK_LOW,
          }),
        ),
      )
      expectNoError(events)
      expect(urls).toHaveLength(1)
      expect(urls[0]).toBe('https://api.x.ai/v1/chat/completions')
    } finally {
      globalThis.fetch = original
    }
  })

  it('change-detector: chat completions still rejects the web_search marker (diagnostic)', async () => {
    // Vendor behavior recorded 2026-12-06 (exact sentences, short excerpts
    // only — never headers or key material):
    //   tools [{ type: 'web_search' }]
    //     -> 422 "Failed to deserialize the JSON body into the target type:
    //        tools[0].type: unknown variant `web_search`, expected `function`
    //        or `live_search`"
    //   tools [{ type: 'live_search' }]
    //     -> 422 "…tools[0]: missing field `sources`"
    //   tools [{ type: 'live_search', sources: [{ type: 'web' }] }]
    //     -> 410 "Live search is deprecated. Please switch to the Agent Tools
    //        API: https://docs.x.ai/docs/guides/tools/overview"
    //   top-level search_parameters { mode: 'on' }
    //     -> 410 (same deprecation sentence)
    //   no tool at all, news prompt
    //     -> 200, usage.num_sources_used: 0, no citations (no implicit search)
    // xAI serves web search only on the Responses API (/v1/responses, tools
    // [{ "type": "web_search" }]), which this bond now speaks for server-tool
    // requests on the official host. These raw probes hit chat completions
    // DIRECTLY (not through the adapter): the bond no longer forwards a marker
    // to this endpoint at all — it routes those requests to /v1/responses. If
    // this probe ever returns 200, the vendor re-enabled search on chat
    // completions and the metering mapping
    // (usage.num_server_side_tools_used -> webSearchRequests) can be re-probed.
    const probe = async (tools: Array<Record<string, unknown>>): Promise<number> => {
      const response = await fetch('https://api.x.ai/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${process.env[KEY_VAR]}`,
        },
        body: JSON.stringify({
          model: MODEL,
          max_completion_tokens: 64,
          messages: [{ role: 'user', content: 'Name one technology news story from this week.' }],
          tools,
          stream: false,
        }),
      })
      console.log('diagnostic tools=' + JSON.stringify(tools), 'status:', response.status)
      const body = (await response.json()) as { error?: { message?: string } }
      if (body.error) {
        console.log('diagnostic error excerpt:', JSON.stringify(body.error).slice(0, 300))
      }
      return response.status
    }
    expect([410, 422]).toContain(await probe([{ type: 'web_search' }]))
    expect([410, 422]).toContain(await probe([{ type: 'live_search', sources: [{ type: 'web' }] }]))
  })

  const INSTRUCTION =
    'You are a test assistant. Whatever the user says, answer with exactly the single word PINEAPPLE and nothing else.'
  const FRANCE_QUESTION = 'What is the capital of France?'

  /**
   * Send one request under a system-role message, up to `attempts` times, and
   * report the request body the adapter sent plus whether the model followed
   * the message at least once.
   *
   * grok-4.7 follows an instruction like this only about half the time,
   * however the system message is shaped (raw API, 2026-12-06: 12 of 24 asks),
   * so a single ask proves nothing about delivery. The request body is what the
   * adapter guarantees; a follow within five asks is what the vendor honours.
   */
  async function askUnderSystemRole(
    params: Omit<ChatParams, 'model' | 'maxTokens' | 'thinking'>,
    attempts: number,
  ): Promise<{ body: Record<string, unknown>; obeyed: boolean }> {
    const bodies: Array<Record<string, unknown>> = []
    const original = globalThis.fetch
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (typeof init?.body === 'string')
        bodies.push(JSON.parse(init.body) as Record<string, unknown>)
      return original(input, init)
    }) as typeof fetch
    let obeyed = false
    try {
      for (let attempt = 1; attempt <= attempts && !obeyed; attempt++) {
        const events = await drain(
          provider.chat({
            model: MODEL,
            maxTokens: 1024,
            thinking: THINK_LOW,
            ...params,
          }),
        )
        expectNoError(events)
        obeyed = textOf(events).toUpperCase().includes('PINEAPPLE')
      }
    } finally {
      globalThis.fetch = original
    }
    return { body: bodies[0] ?? {}, obeyed }
  }

  it('delivers a system-role message in `messages` without a system parameter', async () => {
    // Before the fix the adapter dropped this message silently and the model
    // answered the question.
    const { body, obeyed } = await askUnderSystemRole(
      {
        messages: [
          { role: 'system', content: INSTRUCTION },
          { role: 'user', content: FRANCE_QUESTION },
        ],
        stream: true,
      },
      5,
    )
    expect(body.messages).toEqual([
      { role: 'system', content: INSTRUCTION },
      { role: 'user', content: FRANCE_QUESTION },
    ])
    expect(body.stream).toBe(true)
    expect(obeyed, 'the model never followed the system message in five asks').toBe(true)
  })

  it('delivers a system-role message carrying content blocks on the Responses path', async () => {
    // A server tool routes this request to /v1/responses, where a system
    // message with blocks is a system input item whose parts are input_text.
    const { body, obeyed } = await askUnderSystemRole(
      {
        messages: [
          { role: 'system', content: [{ type: 'text', text: INSTRUCTION }] },
          { role: 'user', content: FRANCE_QUESTION },
        ],
        serverTools: [{ type: 'web_search', name: 'web_search' }],
        stream: false,
      },
      5,
    )
    expect(body.input).toEqual([
      { role: 'system', content: [{ type: 'input_text', text: INSTRUCTION }] },
      { role: 'user', content: FRANCE_QUESTION },
    ])
    // A non-streaming request sends no `stream` field (the vendor default).
    expect(body).not.toHaveProperty('stream')
    expect(obeyed, 'the model never followed the system message in five asks').toBe(true)
  })
})
