/**
 * LIVE integration tests against the real Google Gemini API (model
 * `gemini-4-hydrogen`).
 *
 * These tests make REAL API calls that cost money and are excluded from the
 * ordinary unit run (`vitest.config.ts` excludes this file). Run them only
 * through the live config:
 *
 *   npm run test:live
 *
 * They require `GOOGLE_AI_API_KEY` in the environment and FAIL LOUDLY without
 * it — they never skip silently. No fetch is mocked anywhere in this file.
 *
 * @module
 */

import { describe, expect, it } from 'vitest'

import type { AITool, ChatEvent, ChatMessage } from '@molecule/api-ai'

import { createProvider } from '../provider.js'

const MODEL = 'gemini-4-hydrogen'
const BASE_URL = 'https://generativelanguage.googleapis.com/v1beta'
const BAD_BASE_URL = 'https://nonexistent-host.invalid/v1beta'
const ABORT_REASON = 'live-test-abort'

if (!process.env.GOOGLE_AI_API_KEY || process.env.GOOGLE_AI_API_KEY.length === 0) {
  throw new Error(
    'GOOGLE_AI_API_KEY is not set: the live integration suite makes REAL Google Gemini API calls and refuses to run without it. Set GOOGLE_AI_API_KEY (e.g. via the machine key helper) to run this suite.',
  )
}

// Config is passed explicitly (key + base URL) so the run targets Google's own
// endpoint deterministically and never picks up a GOOGLE_AI_BASE_URL override
// meant for something else. The key is never logged or asserted on.
const provider = createProvider({
  apiKey: process.env.GOOGLE_AI_API_KEY,
  baseUrl: BASE_URL,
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
 * very next read can resolve with a real event (observed live on both this bond
 * and the OpenAI sibling). The adapter's contract is that the CALLER's abort
 * reason propagates as a throw — asserted here — and that this happens promptly
 * rather than hanging (bounded by this loop's deadline and the suite timeout).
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

/** A real 1x1 PNG (transparent pixel) — Google receives attachments natively as inlineData, so the bytes must be a real image. */
const png1x1Base64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII='

const attachmentMessage = (): ChatMessage[] => [
  {
    role: 'user',
    content: [
      {
        type: 'text',
        text: 'There is an image attached to this message. One short sentence: is an attachment present?',
      },
      { type: 'image', mediaType: 'image/png', data: png1x1Base64 },
    ],
  },
]

const searchMessages = (): ChatMessage[] => [
  {
    role: 'user',
    content:
      'Search the web for the current price of one Bitcoin in US dollars, then state it in one sentence.',
  },
]

describe('Google Gemini (live)', () => {
  it('a. streams text with a final done carrying positive token usage', async () => {
    const events = await collect(
      'streaming text',
      provider.chat({
        model: MODEL,
        messages: userMessage('Reply with exactly: hello'),
        stream: true,
        maxTokens: 512,
      }),
    )
    expect(events.length).toBeGreaterThan(0)
    expect(textsOf(events).length).toBeGreaterThan(0)
    const done = doneOf(events)
    expect(done).toBeDefined()
    expect(events[events.length - 1]?.type).toBe('done')
    expect(done?.usage.inputTokens).toBeGreaterThan(0)
    expect(done?.usage.outputTokens).toBeGreaterThan(0)
    console.log(`[live] streaming usage: ${JSON.stringify(done?.usage)}`)
  })

  it('b. non-streaming call returns text and done', async () => {
    const events = await collect(
      'non-streaming',
      provider.chat({
        model: MODEL,
        messages: userMessage('Reply with exactly: pong'),
        stream: false,
        maxTokens: 512,
      }),
    )
    expect(textsOf(events).length).toBeGreaterThan(0)
    const done = doneOf(events)
    expect(done).toBeDefined()
    expect(events[events.length - 1]?.type).toBe('done')
    expect(done?.usage.inputTokens).toBeGreaterThan(0)
    console.log(`[live] non-streaming usage: ${JSON.stringify(done?.usage)}`)
  })

  it('c. returns a tool_use event with the requested tool and a parsed city argument', async () => {
    const events = await collect(
      'tool call',
      provider.chat({
        model: MODEL,
        messages: userMessage('What is the weather in Paris right now?'),
        tools: [weatherTool],
        toolChoice: { type: 'tool', name: 'get_weather' },
        stream: true,
        maxTokens: 512,
      }),
    )
    expect(doneOf(events)).toBeDefined()
    const toolUses = toolUsesOf(events)
    expect(toolUses.length).toBeGreaterThan(0)
    expect(toolUses[0]?.name).toBe('get_weather')
    expect(typeof toolUses[0]?.input).toBe('object')
    expect((toolUses[0]?.input as Record<string, unknown>).city).toEqual(expect.any(String))
    const startIdx = events.findIndex((e) => e.type === 'tool_use_start')
    expect(startIdx).toBeGreaterThanOrEqual(0)
    expect(events.findIndex((e) => e.type === 'tool_use')).toBeGreaterThan(startIdx)
    console.log(`[live] tool_use input: ${JSON.stringify(toolUses[0]?.input)}`)
  })

  it('d. accepts a real inline image attachment and replies', async () => {
    const events = await collect(
      'image attachment',
      provider.chat({
        model: MODEL,
        messages: attachmentMessage(),
        stream: true,
        maxTokens: 512,
      }),
    )
    // Google receives the attachment natively (inlineData), so acceptance is
    // the assertion; whether the model says anything about the image is
    // recorded, not asserted.
    expect(events.some((e) => e.type === 'error')).toBe(false)
    const done = doneOf(events)
    expect(done).toBeDefined()
    const texts = textsOf(events)
    const reply = texts
      .map((e) => e.content)
      .join('')
      .slice(0, 300)
    console.log(`[live] image attachment: text events=${texts.length} reply=${reply || '(none)'}`)
  })

  it('e. accepts an extraBody generationConfig tunable (topP merged into generationConfig)', async () => {
    const events = await collect(
      'extraBody generationConfig.topP',
      provider.chat({
        model: MODEL,
        messages: userMessage('Reply with one short sentence about the sky.'),
        stream: true,
        maxTokens: 512,
        extraBody: { generationConfig: { topP: 0.9 } },
      }),
    )
    expect(doneOf(events)).toBeDefined()
    expect(textsOf(events).length).toBeGreaterThan(0)
  })

  it('f. a transport failure yields exactly one sanitized error event, not a throw', async () => {
    const badProvider = createProvider({
      apiKey: process.env.GOOGLE_AI_API_KEY,
      baseUrl: BAD_BASE_URL,
    })
    const events = await collect(
      'transport failure',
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
    const iterable = provider.chat({
      model: MODEL,
      messages: userMessage('Count from 1 to 60, one number per line.'),
      stream: true,
      maxTokens: 512,
      signal: controller.signal,
    })
    const iterator = iterable[Symbol.asyncIterator]()
    const first = await iterator.next()
    expect(first.done).toBe(false)
    controller.abort(ABORT_REASON)
    expect(await nextUntilAbort(iterator)).toBe(ABORT_REASON)
    console.log(`[live] abort: first event was ${String(first.value.type)}, abort propagated`)
  })

  it('h. google_search grounding: request accepted, streams; record webSearchRequests', async () => {
    // The platform's agent-loop shape: function tools present, a server search
    // tool, streaming. The adapter sends tools:[functionDeclarations,
    // {google_search:{}}] + toolConfig.includeServerSideToolInvocations.
    const events = await collect(
      'google_search grounding',
      provider.chat({
        model: MODEL,
        messages: searchMessages(),
        tools: [weatherTool],
        serverTools: [{ type: 'google_search', name: 'web_search' }],
        stream: true,
        maxTokens: 800,
      }),
    )
    expect(events.some((e) => e.type === 'error')).toBe(false)
    expect(doneOf(events)).toBeDefined()
    expect(events.length).toBeGreaterThan(1)
    const done = doneOf(events)
    const searchCount = done?.usage.webSearchRequests
    expect(searchCount === undefined || typeof searchCount === 'number').toBe(true)
    if (searchCount !== undefined) expect(searchCount).toBeGreaterThan(0)
    console.log(
      `[live] google_search done.usage: ${JSON.stringify(done?.usage)} (webSearchRequests ${searchCount === undefined ? 'ABSENT — 0 searches, model chose not to search' : searchCount})`,
    )
    const snapshots = usageSnapshotsOf(events)
    console.log(
      `[live] google_search mid-stream usage snapshots: ${snapshots.length}${snapshots.length > 0 ? ` last=${JSON.stringify(snapshots[snapshots.length - 1]?.usage)}` : ''}`,
    )
  })

  it('i. a system-role message in `messages` is folded into systemInstruction', async () => {
    // Before the fix the adapter dropped this message silently and the model
    // answered the question — proof the instruction never reached it. A model
    // may disobey once, so a reply without the word is asked again (three
    // asks at most); at least one must obey.
    let reply = ''
    for (let attempt = 1; attempt <= 3; attempt++) {
      const events = await collect(
        `system-role message (attempt ${attempt})`,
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
        }),
      )
      expect(errorEventsOf(events)).toEqual([])
      reply = textsOf(events)
        .map((e) => e.content)
        .join('')
      console.log(`[live] system-role attempt ${attempt} reply: ${JSON.stringify(reply)}`)
      if (reply.toUpperCase().includes('PINEAPPLE')) break
    }
    expect(reply.toUpperCase()).toContain('PINEAPPLE')
  })
})
