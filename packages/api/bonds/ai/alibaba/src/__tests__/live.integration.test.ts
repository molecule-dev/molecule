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
 * model's answer (nondeterministic). Model replies are only logged.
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
// Hybrid thinking is the Qwen default; these checks pin it off for speed and
// because the vendor rejects thinking on non-streaming requests.
const NO_THINKING = { enable_thinking: false }

beforeAll(() => {
  if (!process.env[KEY_VAR]) {
    throw new Error(
      `Live integration tests call the real Alibaba DashScope API and require ${KEY_VAR} to be set in the environment. Set it (e.g. via the key runner) and re-run: npm run test:live`,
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

  it('records how the adapter answers a web_search server tool (check h, with tool — record only)', async () => {
    // Record-only per the audit brief: NOT a search implementation — learn how
    // the vendor answers the `{ type: 'web_search', name: 'web_search' }`
    // marker (which this adapter forwards verbatim) when a function tool rides
    // along.
    const events = await timed('check h-with-tool round-trip', () =>
      drain(
        provider.chat({
          model: MODEL,
          messages: [
            {
              role: 'user',
              content:
                'Today is December 6, 2026. Name one notable AI or technology news story from the past few days and the publication that reported it. Answer in one or two sentences.',
            },
          ],
          tools: [WEATHER_TOOL],
          serverTools: [{ type: 'web_search', name: 'web_search' }],
          stream: true,
          maxTokens: 256,
          extraBody: NO_THINKING,
        }),
      ),
    )
    const error = events.find((event) => event.type === 'error')
    const done = events.find((event) => event.type === 'done')
    console.log(
      `check h-with-tool events=[${events.map((event) => event.type).join(',')}] errorMessage=`,
      error?.type === 'error' ? JSON.stringify(error.message) : undefined,
    )
    if (done?.type === 'done') console.log('check h-with-tool usage:', JSON.stringify(done.usage))
    // Whatever the vendor answers, the adapter must not throw and must end the
    // stream with a terminal event (done or error), never a hang.
    const last = events[events.length - 1]
    expect(last?.type === 'done' || last?.type === 'error').toBe(true)
  })

  it('records how the adapter answers a bare web_search server tool (check h, no tool — record only)', async () => {
    const events = await timed('check h-no-tool round-trip', () =>
      drain(
        provider.chat({
          model: MODEL,
          messages: [
            {
              role: 'user',
              content:
                'Today is December 6, 2026. Name one notable AI or technology news story from the past few days and the publication that reported it. Answer in one or two sentences.',
            },
          ],
          serverTools: [{ type: 'web_search', name: 'web_search' }],
          stream: true,
          maxTokens: 256,
          extraBody: NO_THINKING,
        }),
      ),
    )
    const error = events.find((event) => event.type === 'error')
    const done = events.find((event) => event.type === 'done')
    console.log(
      `check h-no-tool events=[${events.map((event) => event.type).join(',')}] errorMessage=`,
      error?.type === 'error' ? JSON.stringify(error.message) : undefined,
    )
    if (done?.type === 'done') {
      console.log('check h-no-tool usage:', JSON.stringify(done.usage))
      console.log('check h-no-tool text excerpt:', JSON.stringify(textOf(events).slice(0, 240)))
    }
    const last = events[events.length - 1]
    expect(last?.type === 'done' || last?.type === 'error').toBe(true)
  })

  it('records the vendor raw HTTP status and error sentence for the web_search marker (diagnostic)', async () => {
    // Names and numbers only: status + a short body excerpt. Never headers.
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
    // Both answers are recorded either way; a 200 or a documented rejection is
    // a finding, so only the transport itself is asserted.
    expect(searchOnly.status).toBeGreaterThan(0)
    expect(withFunction.status).toBeGreaterThan(0)
  })
})
