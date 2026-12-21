/**
 * LIVE integration tests against the real Anthropic Messages API
 * (`claude-opus-5-6`, this adapter's own default model).
 *
 * These make real, billable vendor calls (short prompts, small `maxTokens`).
 * They run ONLY through `vitest.live.config.ts` (`npm run test:live`) with
 * `ANTHROPIC_API_KEY` in the environment; the plain unit run excludes this
 * file. The file refuses to run silently: without the key it throws at
 * collection.
 *
 * No fetch mock is installed here — every assertion below is about what the
 * adapter guarantees (event types, usage fields, tool names), never about the
 * wording of the model's answer.
 */

import { describe, expect, it } from 'vitest'

import type { ChatEvent } from '@molecule/api-ai'

import { createProvider } from '../provider.js'

const KEY_VAR = 'ANTHROPIC_API_KEY'
// The adapter's own default model (src/provider.ts).
const MODEL = 'claude-opus-5-6'
// opus-5-6 400-rejects tool_choice `any`/`tool`, as opus-5-5 did (ai-models
// catalog, probed live 2026-12-21), so the ONE check that forces a tool call
// pins the cheapest model documented to still accept forced choice
// (haiku-5-5, verified 2026-10-08) — the assertion stays on the adapter's
// tool-event pipeline.
const FORCED_TOOL_CHOICE_MODEL = 'claude-haiku-5-5'
// Anthropic's server tools take a VERSIONED wire type (the `ServerTool` docs
// in @molecule/api-ai; `webSearchToolType` in ai-models), not the bare
// `web_search` string.
const WEB_SEARCH_TOOL_TYPE = 'web_search_20260209'
// Pinned to the official endpoint: an agent shell can inherit
// ANTHROPIC_BASE_URL pointing at a proxy (see the fail-fast unit test), and
// these calls must reach the real API with the runner-injected key.
const BASE_URL = 'https://api.anthropic.com'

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
    `[anthropic-live] ${label}: ${ms} ms, ${events.length} events ` +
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

describe('Anthropic live API (claude-opus-5-6)', () => {
  it('a. streaming text: text events, one final done, and usage with positive counts', async () => {
    const provider = createProvider({ apiKey, baseUrl: BASE_URL })
    const { events } = await timedCollect(
      'a streaming',
      provider.chat({
        model: MODEL,
        messages: [{ role: 'user', content: 'What is 2+2? Answer with just the number.' }],
        stream: true,
        // The model sometimes thinks before it answers; a 64-token cap can be
        // spent on thinking and leave the reply without text.
        maxTokens: 1024,
      }),
    )
    expect(errorsOf(events)).toEqual([])
    expect(events.some((event) => event.type === 'text')).toBe(true)
    const dones = events.filter((event): event is DoneEvent => event.type === 'done')
    expect(dones).toHaveLength(1)
    expect(events[events.length - 1]?.type).toBe('done')
    expect(dones[0]?.usage.inputTokens).toBeGreaterThan(0)
    expect(dones[0]?.usage.outputTokens).toBeGreaterThan(0)
    console.info(
      `[anthropic-live] a usage: input=${dones[0]?.usage.inputTokens} output=${dones[0]?.usage.outputTokens}`,
    )
  })

  it('b. non-streaming: text and done', async () => {
    const provider = createProvider({ apiKey, baseUrl: BASE_URL })
    const { events } = await timedCollect(
      'b non-streaming',
      provider.chat({
        model: MODEL,
        messages: [{ role: 'user', content: 'Name the capital of France in one word.' }],
        stream: false,
        maxTokens: 1024,
      }),
    )
    expect(errorsOf(events)).toEqual([])
    expect(textOf(events).length).toBeGreaterThan(0)
    const done = doneOf(events)
    expect(done).toBeDefined()
    console.info(
      `[anthropic-live] b usage: input=${done?.usage.inputTokens} output=${done?.usage.outputTokens}`,
    )
  })

  it('c. tool call: tool_use_start before a tool_use named get_weather with a city argument', async () => {
    const provider = createProvider({ apiKey, baseUrl: BASE_URL })
    const { events } = await timedCollect(
      'c tool call',
      provider.chat({
        model: FORCED_TOOL_CHOICE_MODEL,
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
    const startIndex = events.findIndex((event) => event.type === 'tool_use_start')
    const useIndex = events.findIndex((event) => event.type === 'tool_use')
    expect(startIndex).toBeGreaterThanOrEqual(0)
    expect(useIndex).toBeGreaterThan(startIndex)
    const uses = events.filter(
      (event): event is Extract<ChatEvent, { type: 'tool_use' }> => event.type === 'tool_use',
    )
    expect(uses.length).toBeGreaterThan(0)
    expect(uses[0]?.name).toBe('get_weather')
    const input = uses[0]?.input as Record<string, unknown>
    expect(typeof input.city).toBe('string')
    console.info(`[anthropic-live] c tool input: ${JSON.stringify(uses[0]?.input)}`)
  })

  it('d. attachments: text + PDF document + 1x1 PNG image accepted and answered', async () => {
    const provider = createProvider({ apiKey, baseUrl: BASE_URL })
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
    // The request must be ACCEPTED — no error event of any kind. This adapter
    // delivers documents NATIVELY (a base64 `document` source block), so the
    // reply below is recorded, not asserted: what the model says about the
    // attachments is the model's business; acceptance is the adapter's.
    expect(errorsOf(events)).toEqual([])
    expect(textOf(events).length).toBeGreaterThan(0)
    expect(doneOf(events)).toBeDefined()
    console.info(`[anthropic-live] d reply: ${JSON.stringify(textOf(events))}`)
  })

  it('e. extraBody: a documented stop_sequences tunable rides through and is accepted', async () => {
    // temperature/top_p/top_k are 400-rejected on current Anthropic models
    // (ai-models catalog, `rejectsTemperature`, probed live 2026-09/10), so the
    // documented tunable here is `stop_sequences` — a Messages API parameter
    // that still rides through `extraBody`.
    const provider = createProvider({ apiKey, baseUrl: BASE_URL })
    const { events } = await timedCollect(
      'e extraBody',
      provider.chat({
        model: MODEL,
        messages: [{ role: 'user', content: 'Say hello in one word.' }],
        stream: true,
        maxTokens: 64,
        extraBody: { stop_sequences: ['END'] },
      }),
    )
    expect(errorsOf(events)).toEqual([])
    expect(doneOf(events)).toBeDefined()
  })

  it('f. unreachable host: no throw, exactly one sanitized error event', async () => {
    const provider = createProvider({ apiKey, baseUrl: 'https://nonexistent-host.invalid' })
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
    const provider = createProvider({ apiKey, baseUrl: BASE_URL })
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

  it('h. web search: serverTools with a function tool runs a search and meters webSearchRequests', async () => {
    // The platform's agent-loop shape: a client function tool alongside a
    // server tool on one request. Anthropic runs the search server-side and
    // reports the count on `usage.server_tool_use.web_search_requests`, which
    // the adapter maps to `TokenUsage.webSearchRequests` (counted
    // `server_tool_use` blocks are the fallback when message_delta omits it).
    const provider = createProvider({ apiKey, baseUrl: BASE_URL })
    const { events } = await timedCollect(
      'h web search',
      provider.chat({
        model: MODEL,
        messages: [
          {
            role: 'user',
            content:
              'Today is December 6, 2026. Use web search to find one notable AI news story from the past few days and name the publication that reported it. One sentence. The get_weather tool cannot answer this — do not call it.',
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
        serverTools: [{ type: WEB_SEARCH_TOOL_TYPE, name: 'web_search' }],
        stream: true,
        maxTokens: 600,
      }),
    )
    expect(errorsOf(events)).toEqual([])
    const done = doneOf(events)
    expect(done).toBeDefined()
    // The adapter meters the search it ran — billed per search, on top of tokens.
    expect(done?.usage.webSearchRequests).toBeGreaterThanOrEqual(1)
    console.info(
      `[anthropic-live] h usage: input=${done?.usage.inputTokens} output=${done?.usage.outputTokens} webSearchRequests=${done?.usage.webSearchRequests}`,
    )
  })

  it('change-detector: the bare `web_search` server-tool type is rejected by the vendor (diagnostic)', async () => {
    // Vendor behavior recorded 2026-12-06: Anthropic rejects the UNVERSIONED
    // server-tool type with a 400 — `ServerTool.type` must be the versioned
    // string (`web_search_20260209` on the 4.6+ fleet). If this probe ever
    // succeeds, the vendor started accepting the bare type and check h's
    // versioned pin can be revisited. The adapter contract on a rejected
    // request is asserted here: no throw, exactly one sanitized error event,
    // terminal stream.
    const provider = createProvider({ apiKey, baseUrl: BASE_URL })
    const { events } = await timedCollect(
      'h2 bare type probe',
      provider.chat({
        model: MODEL,
        messages: [
          { role: 'user', content: 'Name one technology news story from this week. One sentence.' },
        ],
        serverTools: [{ type: 'web_search', name: 'web_search' }],
        stream: true,
        maxTokens: 64,
      }),
    )
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ type: 'error', errorKey: 'ai.error.apiError' })
  })

  it('i. a system-role message in `messages` is folded into the system prompt', async () => {
    // Before the fix the adapter dropped this message silently and the model
    // answered the question — proof the instruction never reached it. A model
    // may disobey once, so a reply without the word is asked again (three
    // asks at most); at least one must obey.
    const provider = createProvider({ apiKey, baseUrl: BASE_URL })
    let reply = ''
    for (let attempt = 1; attempt <= 3; attempt++) {
      const { events } = await timedCollect(
        `i system-role message (attempt ${attempt})`,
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
      )
      expect(errorsOf(events)).toEqual([])
      reply = textOf(events)
      console.info(`[anthropic-live] i attempt ${attempt} reply: ${JSON.stringify(reply)}`)
      if (reply.toUpperCase().includes('PINEAPPLE')) break
    }
    expect(reply.toUpperCase()).toContain('PINEAPPLE')
  })

  it('j. tool round-trip: a tool_use replayed without a thinking block, beside a tool_result, is answered', async () => {
    // Synthase's executor loop, second request: the assistant turn comes back
    // as its tool_use blocks only (this adapter replays no thinking blocks) and
    // the tool's output follows as a tool_result. Claude Opus 5.6 binds thinking
    // blocks to their conversation by default, so this is the shape that rule
    // could have refused (it does not: probed live 2026-12-21, as on Opus 5.5).
    // The model is asked for the call under `auto` — it rejects a forced one.
    const provider = createProvider({ apiKey, baseUrl: BASE_URL })
    const base = {
      model: MODEL,
      system: 'You are a coding assistant. Use a tool whenever one answers the request.',
      tools: [
        {
          name: 'add',
          description: 'Add two integers and return their sum.',
          parameters: {
            type: 'object',
            properties: { a: { type: 'number' }, b: { type: 'number' } },
            required: ['a', 'b'],
          },
        },
      ],
      thinking: { type: 'enabled' as const, budgetTokens: 16_000, effort: 'medium' },
      stream: true as const,
      maxTokens: 4096,
    }
    const user = {
      role: 'user' as const,
      content: 'Use the add tool to add 2 and 3, then answer with one short sentence.',
    }
    let use: Extract<ChatEvent, { type: 'tool_use' }> | undefined
    for (let attempt = 1; attempt <= 3 && !use; attempt++) {
      const { events } = await timedCollect(
        `j tool call (attempt ${attempt})`,
        provider.chat({ ...base, messages: [user] }),
      )
      expect(errorsOf(events)).toEqual([])
      use = events.find(
        (event): event is Extract<ChatEvent, { type: 'tool_use' }> => event.type === 'tool_use',
      )
    }
    expect(use, 'the model made no tool call in three attempts').toBeDefined()
    const { events } = await timedCollect(
      'j tool round-trip',
      provider.chat({
        ...base,
        messages: [
          user,
          {
            role: 'assistant',
            content: [{ type: 'tool_use', id: use!.id, name: use!.name, input: use!.input }],
          },
          {
            role: 'user',
            content: [{ type: 'tool_result', tool_use_id: use!.id, content: '5' }],
          },
        ],
      }),
    )
    // The second request must be ACCEPTED — no error event of any kind — and
    // answered with visible text.
    expect(errorsOf(events)).toEqual([])
    expect(textOf(events).length).toBeGreaterThan(0)
    expect(doneOf(events)).toBeDefined()
    console.info(`[anthropic-live] j reply: ${JSON.stringify(textOf(events))}`)
  })
})
