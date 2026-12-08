/**
 * LIVE integration tests — real calls against the real Alibaba DashScope API,
 * no fetch mocks.
 *
 * These NEVER run in the plain unit suite (`vitest.config.ts` excludes this
 * file). They run only through `vitest.live.config.ts`:
 *
 *     npm run test:live          # requires DASHSCOPE_API_KEY in the environment
 *
 * Every assertion targets what the ADAPTER guarantees, never the content of a
 * model's answer (nondeterministic). Model replies are only logged. The
 * web-search checks (h1–h4) assert the recorded vendor behaviour of the
 * Responses path — see the block comment above them.
 *
 * Qwen3.8 hybrid models think by default (`enable_thinking: true`), which
 * slows and lengthens every reply and is REJECTED outright on non-streaming
 * requests — the checks pass the vendor-documented `enable_thinking: false`
 * through `extraBody` (exactly what the platform's forced-tool turns send) to
 * keep them small; the extraBody acceptance check uses a different documented
 * tunable (`top_p`).
 *
 * @module
 */

import { crc32, deflateSync } from 'node:zlib'

import { beforeAll, describe, expect, it } from 'vitest'

import type { ChatEvent } from '@molecule/api-ai'

import { createProvider } from '../provider.js'

const KEY_VAR = 'DASHSCOPE_API_KEY'
const MODEL = 'qwen3.8-flash'
const MODEL_FLAGSHIP = 'qwen4-max'
// A model the vendor's Responses endpoint DOES serve for this account (the two
// headline models are refused there today — see the search checks below).
const MODEL_RESPONSES = 'qwen3.7-plus'
// Hybrid thinking is the Qwen default; these checks pin it off for speed and
// because the vendor rejects thinking on non-streaming requests. The vendor
// accepts `enable_thinking` on the Responses endpoint too (verified live
// 2026-12-06) and documents `reasoning.effort` as taking precedence over it.
const NO_THINKING = { enable_thinking: false }

beforeAll(() => {
  if (!process.env[KEY_VAR]) {
    throw new Error(
      `Live integration tests call the real Alibaba DashScope API and require ${KEY_VAR} to be set in the environment. Set it in this shell's environment and re-run: npm run test:live`,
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

const WEATHER_TOOL = {
  name: 'get_weather',
  description: 'Get the current weather for a city',
  parameters: {
    type: 'object',
    properties: { city: { type: 'string' } },
    required: ['city'],
  },
} as const

/** One raw DashScope probe (for vendor-behavior diagnostics), unstreamed. */
async function rawChat(body: Record<string, unknown>): Promise<{ status: number; text: string }> {
  const response = await fetch(
    'https://dashscope-us.aliyuncs.com/compatible-mode/v1/chat/completions',
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${process.env[KEY_VAR]}`,
      },
      body: JSON.stringify(body),
    },
  )
  return { status: response.status, text: (await response.text()).slice(0, 400) }
}

describe('Alibaba live integration (real API)', () => {
  it('streams text, then done, with token usage (check a)', async () => {
    const events = await timed('check a round-trip', () =>
      drain(
        provider.chat({
          model: MODEL,
          messages: [{ role: 'user', content: 'Reply with exactly one word: ready' }],
          stream: true,
          maxTokens: 64,
          extraBody: NO_THINKING,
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

  it('streams a short answer on qwen4-max (second catalog model)', async () => {
    const events = await timed('qwen4-max round-trip', () =>
      drain(
        provider.chat({
          model: MODEL_FLAGSHIP,
          messages: [{ role: 'user', content: 'Reply with exactly one word: ok' }],
          stream: true,
          maxTokens: 64,
          extraBody: NO_THINKING,
        }),
      ),
    )
    expectNoError(events)
    expect(events.some((event) => event.type === 'text')).toBe(true)
    expect(events.some((event) => event.type === 'done')).toBe(true)
    const done = events.find((event) => event.type === 'done')
    if (done?.type === 'done') console.log('qwen4-max usage:', JSON.stringify(done.usage))
  })

  // The four catalog models the explicit cache was first verified on
  // (2026-12-07). The two older ones are deprecated but still served, and the
  // catalog bills their native cache writes at the explicit creation price.
  it.each([MODEL, MODEL_FLAGSHIP, 'qwen3.8-max', 'qwen3.7-max'])(
    'bills a system-block cache_control marker as an explicit cache write, then a read (%s)',
    async (model) => {
      // The system-block marker puts the request on Alibaba's EXPLICIT cache: the
      // first request that carries a prefix pays to write it (about 125% of the
      // input price for the 5-minute entry), the next one reads it. The bond
      // must report both, each under its own price. A fresh prefix well over the
      // explicit cache's 1,024-token minimum, so the first request writes.
      const lines: string[] = []
      for (let i = 0; i < 220; i++)
        lines.push(`Line ${i}: the quarterly ledger for region ${i} lists ${i * 7} items.`)
      const system = `Reference ledger ${Date.now().toString(36)}.\n${lines.join('\n')}`
      const turn = () =>
        drain(
          provider.chat({
            model,
            system,
            cacheControl: { type: 'ephemeral' },
            messages: [{ role: 'user', content: 'Reply with exactly one word: ok' }],
            stream: true,
            maxTokens: 16,
            extraBody: NO_THINKING,
          }),
        )

      const firstEvents = await timed(`cache write ${model} round-trip`, turn)
      expectNoError(firstEvents)
      const first = firstEvents.find((event) => event.type === 'done')
      if (first?.type !== 'done') throw new Error('first request yielded no done event')
      console.log(`cache write ${model} usage:`, JSON.stringify(first.usage))
      // The written tokens are reported separately — never folded into plain input.
      expect(first.usage.cacheCreationInputTokens ?? 0).toBeGreaterThan(1024)
      expect(first.usage.cacheReadInputTokens ?? 0).toBe(0)
      expect(first.usage.inputTokens).toBeGreaterThan(0)
      expect(first.usage.inputTokens).toBeLessThan(1024)

      const secondEvents = await timed(`cache read ${model} round-trip`, turn)
      expectNoError(secondEvents)
      const second = secondEvents.find((event) => event.type === 'done')
      if (second?.type !== 'done') throw new Error('second request yielded no done event')
      console.log(`cache read ${model} usage:`, JSON.stringify(second.usage))
      // The repeat reads the entry back: a read, no second write.
      expect(second.usage.cacheReadInputTokens ?? 0).toBeGreaterThan(1024)
      expect(second.usage.cacheCreationInputTokens ?? 0).toBe(0)
    },
  )

  it('answers a non-streaming call with text and done (check b)', async () => {
    const events = await timed('check b round-trip', () =>
      drain(
        provider.chat({
          model: MODEL,
          messages: [{ role: 'user', content: 'Reply with exactly one word: ok' }],
          stream: false,
          maxTokens: 64,
          // Qwen3.8 hybrid models reject thinking on non-streaming requests,
          // so this shape needs thinking explicitly off.
          extraBody: NO_THINKING,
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
          tools: [WEATHER_TOOL],
          stream: true,
          maxTokens: 128,
          extraBody: NO_THINKING,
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
                  // DashScope rejects a 1x1 image with 400
                  // invalid_parameter_error "The image length and width do
                  // not meet the model['s] requirements" (observed live
                  // 2026-12-06), so this carries a 64x64 PNG above that floor.
                  data: makePng(64, 64).toString('base64'),
                },
              ],
            },
          ],
          stream: true,
          maxTokens: 128,
          extraBody: NO_THINKING,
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
          extraBody: { top_p: 0.9, ...NO_THINKING },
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
      extraBody: NO_THINKING,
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

  // ------------------------------------------------------------------
  // Server tools (web search) — the Responses API path
  // ------------------------------------------------------------------
  // The vendor's chat-completions search (`enable_search` + `search_options`)
  // is "Not supported" for Qwen4 / Qwen3.8 models
  // (https://www.alibabacloud.com/help/en/model-studio/web-search), so a
  // request carrying `serverTools` is routed to `/v1/responses` (the
  // documented "Supported" path). Vendor behaviour per model, recorded live
  // 2026-12-06 on dashscope-us.aliyuncs.com:
  //  - qwen3.7-plus (and qwen-plus / qwen3.5-plus): served — real searches.
  //  - qwen3.8-flash / qwen4-max: REFUSED with 403
  //    `PERMISSION_DENIED "No API-key provided."` (non-streaming) or an
  //    in-stream `response.failed` with `error: {message: "No API-key
  //    provided.", code: "server_error"}` (streaming) — while the same two
  //    models work fine on chat/completions. The adapter answers both shapes
  //    with its sanitized error event. When Alibaba enables Responses for
  //    these models, the refusal checks below FAIL — flip them to the
  //    search-count assertions used for qwen3.7-plus.
  const NEWS_PROMPT =
    'Today is December 6, 2026. Name one notable AI or technology news story from the past few days and the publication that reported it. Answer in one or two sentences.'
  const SEARCH_TOOL = { type: 'web_search', name: 'web_search' } as const

  it('runs a real web search with a function tool on the Responses path (check h1, qwen3.7-plus, streaming)', async () => {
    // NO `enable_thinking:false` here: verified live 2026-12-06, with thinking
    // off qwen3.7-plus answers from memory and skips the search entirely
    // (tool_usage: {}) — the agentic search is a thinking-mode behaviour.
    const events = await timed('check h1 round-trip', () =>
      drain(
        provider.chat({
          model: MODEL_RESPONSES,
          messages: [{ role: 'user', content: NEWS_PROMPT }],
          tools: [WEATHER_TOOL],
          serverTools: [SEARCH_TOOL],
          stream: true,
          maxTokens: 512,
        }),
      ),
    )
    expectNoError(events)
    const done = events.find((event) => event.type === 'done')
    expect(done?.type).toBe('done')
    if (done?.type !== 'done') return
    // The vendor reported this request's search count on the wire
    // (tool_usage.web_search.num_requests / usage.x_tools.web_search.count).
    expect(done.usage.webSearchRequests).toBeGreaterThanOrEqual(1)
    console.log('check h1 search count:', done.usage.webSearchRequests)
    console.log('check h1 usage:', JSON.stringify(done.usage))
    console.log('check h1 text excerpt:', JSON.stringify(textOf(events).slice(0, 200)))
  })

  it('runs a real web search on the Responses path (check h2, qwen3.7-plus, non-streaming)', async () => {
    const events = await timed('check h2 round-trip', () =>
      drain(
        provider.chat({
          model: MODEL_RESPONSES,
          messages: [{ role: 'user', content: NEWS_PROMPT }],
          tools: [WEATHER_TOOL],
          serverTools: [SEARCH_TOOL],
          stream: false,
          maxTokens: 512,
        }),
      ),
    )
    expectNoError(events)
    const done = events.find((event) => event.type === 'done')
    expect(done?.type).toBe('done')
    if (done?.type !== 'done') return
    expect(done.usage.webSearchRequests).toBeGreaterThanOrEqual(1)
    console.log('check h2 search count:', done.usage.webSearchRequests)
    console.log('check h2 usage:', JSON.stringify(done.usage))
  })

  it.each([MODEL, MODEL_FLAGSHIP])(
    'answers the vendor refusal of %s on the Responses path with the sanitized error, never a done (recorded vendor behaviour, streaming)',
    async (model) => {
      const events = await timed(`check h-refusal ${model} round-trip`, () =>
        drain(
          provider.chat({
            model,
            messages: [{ role: 'user', content: NEWS_PROMPT }],
            tools: [WEATHER_TOOL],
            serverTools: [SEARCH_TOOL],
            stream: true,
            maxTokens: 256,
          }),
        ),
      )
      // Recorded live 2026-12-06: the vendor refuses these models on
      // /v1/responses (see the block comment above). The adapter must surface
      // exactly one sanitized error event and never report a successful done.
      const errors = events.filter((event) => event.type === 'error')
      expect(errors).toHaveLength(1)
      expect(errors[0]).toMatchObject({ errorKey: 'ai.error.apiError' })
      expect(events.some((event) => event.type === 'done')).toBe(false)
      expect(events.some((event) => event.type === 'text')).toBe(false)
    },
  )

  it.each([MODEL, MODEL_FLAGSHIP])(
    'answers the vendor refusal of %s on the Responses path with the sanitized error (recorded vendor behaviour, non-streaming)',
    async (model) => {
      const events = await timed(`check h-refusal-ns ${model} round-trip`, () =>
        drain(
          provider.chat({
            model,
            messages: [{ role: 'user', content: NEWS_PROMPT }],
            tools: [WEATHER_TOOL],
            serverTools: [SEARCH_TOOL],
            stream: false,
            maxTokens: 256,
          }),
        ),
      )
      // Recorded live 2026-12-06: HTTP 403 PERMISSION_DENIED for these models.
      expect(events).toHaveLength(1)
      expect(events[0]).toMatchObject({ type: 'error', errorKey: 'ai.error.apiError' })
    },
  )

  it('completes a two-turn tool conversation on the Responses path with no tool-call loop (check h3, qwen3.7-plus)', async () => {
    const SEARCH_AND_WEATHER_PROMPT =
      'Do both of these, then stop without writing a final answer: (1) use web search to find one notable AI news story from the past few days, (2) call the get_weather function tool for Tokyo.'
    const toolResult = JSON.stringify({
      city: 'Tokyo',
      temperature_c: 18,
      condition: 'Cloudy, light rain',
    })

    // Turn 1: the model must call the function tool (search may also run).
    // No `enable_thinking:false` — see check h1: thinking-off skips the
    // search, and this check exercises the reasoning+search replay.
    const turn1 = await timed('check h3 turn 1', () =>
      drain(
        provider.chat({
          model: MODEL_RESPONSES,
          messages: [{ role: 'user', content: SEARCH_AND_WEATHER_PROMPT }],
          tools: [WEATHER_TOOL],
          serverTools: [SEARCH_TOOL],
          stream: true,
          maxTokens: 768,
        }),
      ),
    )
    expectNoError(turn1)
    const use = turn1.find((event) => event.type === 'tool_use')
    if (use?.type !== 'tool_use') throw new Error('turn 1 produced no tool_use event')
    console.log(
      'check h3 turn 1: tool_use',
      use.name,
      JSON.stringify(use.input),
      'signature:',
      use.signature ? 'present' : 'absent',
    )
    const turn1Done = turn1.find((event) => event.type === 'done')
    if (turn1Done?.type === 'done') {
      console.log('check h3 turn 1 usage:', JSON.stringify(turn1Done.usage))
    }

    const replayedCall = {
      type: 'tool_use' as const,
      id: use.id,
      name: use.name,
      input: use.input,
      ...(use.signature ? { signature: use.signature } : {}),
    }

    // Turn 2 (stateless): full conversation + the tool result. The replayed
    // reasoning/search items ride in the call's signature.
    const turn2 = await timed('check h3 turn 2', () =>
      drain(
        provider.chat({
          model: MODEL_RESPONSES,
          messages: [
            { role: 'user', content: SEARCH_AND_WEATHER_PROMPT },
            { role: 'assistant', content: [replayedCall] },
            {
              role: 'user',
              content: [{ type: 'tool_result', tool_use_id: use.id, content: toolResult }],
            },
          ],
          tools: [WEATHER_TOOL],
          serverTools: [SEARCH_TOOL],
          stream: true,
          maxTokens: 512,
        }),
      ),
    )
    expectNoError(turn2)
    expect(turn2.some((event) => event.type === 'done')).toBe(true)
    const turn2Text = textOf(turn2)
    expect(turn2Text.length).toBeGreaterThan(0)
    // Loop guard: the model must NOT re-issue the same tool call it already
    // got a result for.
    const turn2Calls = turn2.filter(
      (event) => event.type === 'tool_use' && (event as { name: string }).name === use.name,
    )
    expect(turn2Calls).toHaveLength(0)
    const turn2Done = turn2.find((event) => event.type === 'done')
    if (turn2Done?.type === 'done') {
      console.log('check h3 turn 2 usage:', JSON.stringify(turn2Done.usage))
    }
    console.log('check h3 turn 2 text excerpt:', JSON.stringify(turn2Text.slice(0, 200)))

    // Turn 3 (follow-up): the model answers from what it has; again no loop.
    // Whether the final reply carries visible text is the MODEL's call — a
    // reasoning-heavy reply can spend the whole output budget before any text
    // (seen live 2026-12-06: `done` with zero text events) — so a textless
    // reply is asked again, the same vendor-decides-variance pattern the
    // DeepSeek live suite uses for "did it search". The loop guard holds on
    // EVERY attempt: a repeated call fails regardless of retries.
    let turn3: ChatEvent[] = []
    for (let attempt = 1; attempt <= 3; attempt++) {
      turn3 = await timed(`check h3 turn 3 (attempt ${attempt})`, () =>
        drain(
          provider.chat({
            model: MODEL_RESPONSES,
            messages: [
              { role: 'user', content: SEARCH_AND_WEATHER_PROMPT },
              { role: 'assistant', content: [replayedCall] },
              {
                role: 'user',
                content: [{ type: 'tool_result', tool_use_id: use.id, content: toolResult }],
              },
              { role: 'assistant', content: turn2Text },
              {
                role: 'user',
                content:
                  'Now answer in one short sentence: what is the weather in Tokyo, and which news story did you find?',
              },
            ],
            tools: [WEATHER_TOOL],
            serverTools: [SEARCH_TOOL],
            stream: true,
            maxTokens: 512,
          }),
        ),
      )
      expectNoError(turn3)
      expect(turn3.some((event) => event.type === 'done')).toBe(true)
      const turn3Calls = turn3.filter(
        (event) => event.type === 'tool_use' && (event as { name: string }).name === use.name,
      )
      expect(turn3Calls).toHaveLength(0)
      const turn3Done = turn3.find((event) => event.type === 'done')
      if (turn3Done?.type === 'done') {
        console.log(`check h3 turn 3 (attempt ${attempt}) usage:`, JSON.stringify(turn3Done.usage))
      }
      console.log(
        `check h3 turn 3 (attempt ${attempt}) text excerpt:`,
        JSON.stringify(textOf(turn3).slice(0, 200)),
      )
      if (textOf(turn3).length > 0) break
    }
    expect(textOf(turn3).length, 'no attempt produced visible text').toBeGreaterThan(0)
    console.log('check h3 turn 3 text excerpt:', JSON.stringify(textOf(turn3).slice(0, 240)))
  }, 180_000)

  it('keeps a request WITHOUT server tools on /v1/chat/completions (check h4 — the URL is asserted)', async () => {
    const calledUrls: string[] = []
    const realFetch = globalThis.fetch.bind(globalThis)
    const fetchSpy = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      calledUrls.push(String(input))
      return realFetch(input, init)
    }
    globalThis.fetch = fetchSpy as typeof globalThis.fetch
    let events: ChatEvent[]
    try {
      events = await drain(
        provider.chat({
          model: MODEL,
          messages: [{ role: 'user', content: 'Reply with exactly one word: ok' }],
          stream: true,
          maxTokens: 64,
          extraBody: NO_THINKING,
        }),
      )
    } finally {
      globalThis.fetch = realFetch
    }
    expectNoError(events)
    expect(events.some((event) => event.type === 'done')).toBe(true)
    expect(calledUrls).toHaveLength(1)
    expect(calledUrls[0]).toBe(
      'https://dashscope-us.aliyuncs.com/compatible-mode/v1/chat/completions',
    )
  })

  it('records the vendor raw HTTP status and error sentence for the web_search marker on chat/completions (diagnostic)', async () => {
    // Pins WHY server tools must not ride on chat/completions: the vendor
    // rejects the marker with 400 "'function' is a required property…". A raw
    // probe (not through the adapter) — names and numbers only, never headers.
    const searchOnly = await rawChat({
      model: MODEL,
      max_tokens: 64,
      messages: [{ role: 'user', content: 'Name one technology news story from this week.' }],
      tools: [{ type: 'web_search', name: 'web_search' }],
      stream: false,
    })
    console.log('diagnostic tools=[web_search] status:', searchOnly.status)
    console.log('diagnostic tools=[web_search] body excerpt:', JSON.stringify(searchOnly.text))
    const withFunction = await rawChat({
      model: MODEL,
      max_tokens: 64,
      messages: [{ role: 'user', content: 'Name one technology news story from this week.' }],
      tools: [
        {
          type: 'function',
          function: {
            name: 'get_weather',
            description: 'Get the current weather for a city',
            parameters: {
              type: 'object',
              properties: { city: { type: 'string' } },
              required: ['city'],
            },
          },
        },
        { type: 'web_search', name: 'web_search' },
      ],
      stream: false,
    })
    console.log('diagnostic tools=[function, web_search] status:', withFunction.status)
    console.log(
      'diagnostic tools=[function, web_search] body excerpt:',
      JSON.stringify(withFunction.text),
    )
    // The vendor's documented answer: 400 on both shapes. If this flips, the
    // chat-completions marker rejection is gone and this file's comments are stale.
    expect(searchOnly.status).toBe(400)
    expect(withFunction.status).toBe(400)
  })

  it('delivers a system-role message in `messages` without a system parameter (chat completions)', async () => {
    // Before the fix the adapter dropped this message silently and the model
    // answered the question — proof the instruction never reached it. The
    // Responses path is covered by unit tests only (the key is refused for the
    // models that endpoint currently serves).
    const events = await timed('system-role round-trip', () =>
      drain(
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
        }),
      ),
    )
    expectNoError(events)
    const reply = textOf(events)
    expect(reply.toUpperCase()).toContain('PINEAPPLE')
    console.log('system-role reply:', JSON.stringify(reply))
  })
})
