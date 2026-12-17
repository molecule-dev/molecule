/**
 * LIVE integration tests — real calls against the real Mistral API, no fetch mocks.
 *
 * These NEVER run in the plain unit suite (`vitest.config.ts` excludes this
 * file). They run only through `vitest.live.config.ts`:
 *
 *     npm run test:live          # requires MISTRAL_API_KEY in the environment
 *
 * Every assertion targets what the ADAPTER guarantees, never the content of a
 * model's answer (nondeterministic). Model replies are only logged.
 *
 * @module
 */

import { crc32, deflateSync } from 'node:zlib'

import { beforeAll, describe, expect, it } from 'vitest'

import type { ChatEvent, ChatMessage } from '@molecule/api-ai'

import { listModels } from '../models.js'
import { createProvider } from '../provider.js'

const KEY_VAR = 'MISTRAL_API_KEY'
const MODEL = 'mistral-5-nano'
const EU_BASE_URL = 'https://api.eu.mistral.ai/v1'
const THINK_LOW = { type: 'enabled', budgetTokens: 1_000, effort: 'low' } as const

const WEATHER_TOOL = {
  name: 'get_weather',
  description: 'Get the current weather for a city',
  parameters: {
    type: 'object',
    properties: { city: { type: 'string' } },
    required: ['city'],
  },
  execute: async () => 'Sunny, 20C',
} as const

beforeAll(() => {
  if (!process.env[KEY_VAR]) {
    throw new Error(
      `Live integration tests call the real Mistral API and require ${KEY_VAR} to be set in the environment. Set it in this shell's environment and re-run: npm run test:live`,
    )
  }
})

/**
 * Minimal valid truecolor PNG of `width` x `height` pixels — real image bytes
 * without any external dependency.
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
  ihdr[8] = 8
  ihdr[9] = 2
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

/** Minimal valid PDF document containing a single short text line. */
function makePdf(text: string): Buffer {
  const escaped = text.replace(/([()\\])/g, '\\$1')
  const stream = `BT /F1 12 Tf 10 100 Td (${escaped}) Tj ET`
  const objects = [
    '1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n',
    '2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n',
    '3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>endobj\n',
    `4 0 obj<</Length ${stream.length}>>stream\n${stream}\nendstream endobj\n`,
    '5 0 obj<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>endobj\n',
  ]
  let body = '%PDF-1.4\n'
  const offsets = [0]
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(body, 'utf8'))
    body += obj
  }
  const xrefAt = Buffer.byteLength(body, 'utf8')
  body += `xref\n0 ${offsets.length}\n0000000000 65535 f \n`
  for (let i = 1; i < offsets.length; i++) {
    body += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`
  }
  body += `trailer<</Size ${offsets.length}/Root 1 0 R>>\nstartxref\n${xrefAt}\n%%EOF\n`
  return Buffer.from(body, 'utf8')
}

/** Drain a chat stream into an event array, preserving order. */
async function drain(stream: AsyncIterable<ChatEvent>): Promise<ChatEvent[]> {
  const events: ChatEvent[] = []
  for await (const event of stream) events.push(event)
  return events
}

/** Assert the stream carried no error event. */
function expectNoError(events: ChatEvent[]): void {
  const error = events.find((event) => event.type === 'error')
  expect(error).toBeUndefined()
}

const provider = createProvider({ apiKey: process.env[KEY_VAR], baseUrl: EU_BASE_URL })

describe('Mistral live integration (real API)', () => {
  it('lists chat models from the EU regional endpoint', async () => {
    const models = await listModels({ apiKey: process.env[KEY_VAR], baseUrl: EU_BASE_URL })
    const ids = new Set(models.filter((m) => m.capabilities.chat).map((m) => m.id))
    expect(ids.has('mistral-large-4')).toBe(true)
    expect(ids.has('mistral-5-flash')).toBe(true)
    expect(ids.has('mistral-5-nano')).toBe(true)
  })

  it('streams text and thinking with token usage on the EU endpoint', async () => {
    const events = await drain(
      provider.chat({
        model: MODEL,
        messages: [{ role: 'user', content: 'Reply with exactly one word: ready' }],
        stream: true,
        maxTokens: 128,
        thinking: THINK_LOW,
      }),
    )
    expectNoError(events)
    expect(events.some((event) => event.type === 'text')).toBe(true)
    const last = events.at(-1)
    expect(last?.type).toBe('done')
    if (last?.type !== 'done') return
    expect(last.usage.inputTokens + (last.usage.cacheReadInputTokens ?? 0)).toBeGreaterThan(0)
    expect(last.usage.outputTokens).toBeGreaterThan(0)
  })

  it('answers a non-streaming call with text and done', async () => {
    const events = await drain(
      provider.chat({
        model: MODEL,
        messages: [{ role: 'user', content: 'Reply with exactly one word: ok' }],
        stream: false,
        maxTokens: 128,
        thinking: THINK_LOW,
      }),
    )
    expectNoError(events)
    expect(events.some((event) => event.type === 'text')).toBe(true)
    const last = events.at(-1)
    expect(last?.type).toBe('done')
    if (last?.type !== 'done') return
    expect(last.usage.outputTokens).toBeGreaterThan(0)
  })

  it('emits a tool call and accepts replayed assistant reasoning with the tool result', async () => {
    const firstTurn = await drain(
      provider.chat({
        model: MODEL,
        messages: [{ role: 'user', content: 'Check the weather in Paris using get_weather.' }],
        tools: [WEATHER_TOOL],
        toolChoice: 'required',
        stream: true,
        maxTokens: 256,
        thinking: THINK_LOW,
      }),
    )
    expectNoError(firstTurn)
    const toolUse = firstTurn.find((event) => event.type === 'tool_use')
    expect(toolUse).toBeDefined()
    if (!toolUse || toolUse.type !== 'tool_use') return
    const reasoning = firstTurn
      .filter((event) => event.type === 'thinking')
      .map((event) => (event.type === 'thinking' ? event.content : ''))
      .join('')

    const history: ChatMessage[] = [
      { role: 'user', content: 'Check the weather in Paris using get_weather.' },
      {
        role: 'assistant',
        reasoning: reasoning || 'Calling get_weather for Paris.',
        content: [{ type: 'tool_use', id: toolUse.id, name: toolUse.name, input: toolUse.input }],
      },
      {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: toolUse.id, content: 'Sunny, 20C' }],
      },
    ]
    const followUp = await drain(
      provider.chat({
        model: MODEL,
        messages: history,
        tools: [WEATHER_TOOL],
        stream: true,
        maxTokens: 128,
        thinking: THINK_LOW,
      }),
    )
    expectNoError(followUp)
    expect(followUp.some((event) => event.type === 'text')).toBe(true)
    expect(followUp.at(-1)?.type).toBe('done')
  })

  it('accepts image and PDF attachments natively', async () => {
    const pngBase64 = makePng(32, 32).toString('base64')
    const pdfBase64 = makePdf('MISTRAL_LIVE_OK').toString('base64')
    const events = await drain(
      provider.chat({
        model: MODEL,
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: 'Confirm you can read both the image and the PDF.' },
              { type: 'image', mediaType: 'image/png', data: pngBase64 },
              {
                type: 'document',
                mediaType: 'application/pdf',
                data: pdfBase64,
                filename: 'sample.pdf',
              },
            ],
          },
        ],
        stream: false,
        maxTokens: 512,
        thinking: THINK_LOW,
      }),
    )
    expectNoError(events)
    expect(events.some((event) => event.type === 'text')).toBe(true)
    expect(events.at(-1)?.type).toBe('done')
  })

  it('accepts cacheControl prompt_cache_key without error', async () => {
    const system = 'You are a concise engineering assistant. '.repeat(200)
    const events = await drain(
      provider.chat({
        model: MODEL,
        system,
        messages: [{ role: 'user', content: 'Say ok.' }],
        cacheControl: { type: 'ephemeral' },
        stream: false,
        maxTokens: 256,
        thinking: THINK_LOW,
      }),
    )
    expectNoError(events)
    expect(events.at(-1)?.type).toBe('done')
  })

  it('yields a clean error event on transport/auth failure and rejects on caller abort', async () => {
    const badAuth = createProvider({ apiKey: 'invalid-key', baseUrl: EU_BASE_URL })
    const authEvents = await drain(
      badAuth.chat({
        model: MODEL,
        messages: [{ role: 'user', content: 'hi' }],
        stream: false,
        maxTokens: 16,
      }),
    )
    expect(authEvents).toHaveLength(1)
    expect(authEvents[0]?.type).toBe('error')

    const controller = new AbortController()
    controller.abort(new Error('caller-cancelled'))
    await expect(
      drain(
        provider.chat({
          model: MODEL,
          messages: [{ role: 'user', content: 'hi' }],
          signal: controller.signal,
        }),
      ),
    ).rejects.toThrow('caller-cancelled')
  })
})
