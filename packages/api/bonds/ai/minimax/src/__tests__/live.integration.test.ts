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
 * cheapest depth — to keep the live run fast and cheap.
 *
 * No fetch mock is installed here — every assertion below is about what the
 * adapter guarantees (event types, usage fields, tool names and their order),
 * never about the wording of the model's answer.
 */

import { describe, expect, it } from 'vitest'

import type { ChatEvent } from '@molecule/api-ai'

import { createProvider } from '../provider.js'

const KEY_VAR = 'MINIMAX_API_KEY'
const MODEL = 'minimax-m3.1-flash'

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
