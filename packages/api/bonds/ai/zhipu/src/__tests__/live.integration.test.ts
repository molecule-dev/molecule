/**
 * LIVE integration tests — real calls against the real Zhipu API, no fetch
 * mocks.
 *
 * These NEVER run in the plain unit suite (`vitest.config.ts` excludes this
 * file). They run only through `vitest.live.config.ts`:
 *
 *     npm run test:live          # requires ZHIPU_API_KEY in the environment
 *
 * Every assertion targets what the ADAPTER guarantees, never the content of a
 * model's answer (nondeterministic). Model replies are only logged.
 *
 * @module
 */

import { crc32, deflateSync } from 'node:zlib'

import { beforeAll, describe, expect, it } from 'vitest'

import type { ChatEvent } from '@molecule/api-ai'

import { createProvider } from '../provider.js'

const KEY_VAR = 'ZHIPU_API_KEY'
const MODEL = 'glm-5.3-flash'
const MODEL_FLAGSHIP = 'glm-5.4'
// GLM-5.3+ cannot turn thinking off (low | high | max) — pin `low` so short
// checks stay fast and cheap.
const THINK_LOW = { type: 'enabled', budgetTokens: 1_000, effort: 'low' } as const

beforeAll(() => {
  if (!process.env[KEY_VAR]) {
    throw new Error(
      `Live integration tests call the real Zhipu API and require ${KEY_VAR} to be set in the environment. Set it in this shell's environment and re-run: npm run test:live`,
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

describe('Zhipu live integration (real API)', () => {
  it('streams text, then done, with token usage (check a)', async () => {
    const events = await timed('check a round-trip', () =>
      drain(
        provider.chat({
          model: MODEL,
          messages: [{ role: 'user', content: 'Reply with exactly one word: ready' }],
          stream: true,
          maxTokens: 96,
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
          maxTokens: 96,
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

  it('streams a short answer on glm-5.4 (second catalog model)', async () => {
    const events = await timed('glm-5.4 round-trip', () =>
      drain(
        provider.chat({
          model: MODEL_FLAGSHIP,
          messages: [{ role: 'user', content: 'Reply with exactly one word: ok' }],
          stream: true,
          maxTokens: 96,
          thinking: THINK_LOW,
        }),
      ),
    )
    expectNoError(events)
    expect(events.some((event) => event.type === 'text')).toBe(true)
    expect(events.some((event) => event.type === 'done')).toBe(true)
    const done = events.find((event) => event.type === 'done')
    if (done?.type === 'done') console.log('glm-5.4 usage:', JSON.stringify(done.usage))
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
                  data: makePng(1, 1).toString('base64'),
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
          maxTokens: 96,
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

  it('runs web search on a non-streaming call without function tools (check h, no tool)', async () => {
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
          stream: false,
          maxTokens: 256,
          thinking: THINK_LOW,
        }),
      ),
    )
    expectNoError(events)
    const done = events.find((event) => event.type === 'done')
    expect(done?.type).toBe('done')
    if (done?.type !== 'done') return
    console.log('check h-no-tool usage:', JSON.stringify(done.usage))
    console.log('check h-no-tool text excerpt:', JSON.stringify(textOf(events).slice(0, 240)))
    // The adapter reports one billed search when the response carried a
    // `web_search` results array.
    expect(done.usage.webSearchRequests).toBe(1)
  })

  it('records what happens when web search rides along with a function tool (check h, with tool)', async () => {
    // Zhipu's FAQ says function calling and web_search are mutually exclusive
    // in one request — this records what the vendor ACTUALLY answers (error,
    // silent no-search, or a search anyway).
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
          stream: false,
          maxTokens: 256,
          thinking: THINK_LOW,
        }),
      ),
    )
    const error = events.find((event) => event.type === 'error')
    const done = events.find((event) => event.type === 'done')
    console.log(
      `check h-with-tool events=[${events.map((event) => event.type).join(',')}] errorMessage=`,
      error?.type === 'error' ? JSON.stringify(error.message) : undefined,
    )
    if (done?.type === 'done') {
      console.log('check h-with-tool usage:', JSON.stringify(done.usage))
      console.log('check h-with-tool text excerpt:', JSON.stringify(textOf(events).slice(0, 240)))
      console.log(
        'check h-with-tool: webSearchRequests=',
        done.usage.webSearchRequests,
        '(absent means no search happened alongside the function tool)',
      )
    }
    // Record-only check: either shape (rejected, or accepted without search)
    // is informative. The request must not hang and the adapter must not throw.
    expect(events.length).toBeGreaterThan(0)
  })

  it('delivers a system-role message in `messages` without a system parameter (check i)', async () => {
    // Before the fix the adapter dropped this message silently and the model
    // answered the question — proof the instruction never reached it.
    const events = await timed('check i round-trip', () =>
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
          thinking: THINK_LOW,
        }),
      ),
    )
    expectNoError(events)
    const reply = textOf(events)
    expect(reply.toUpperCase()).toContain('PINEAPPLE')
    console.log('check i reply:', JSON.stringify(reply))
  })
})
