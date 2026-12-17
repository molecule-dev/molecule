/**
 * Live integration tests against the real Amazon Bedrock Runtime API.
 *
 * Run only through `npm run test:live` (vitest.live.config.ts) with real AWS
 * credentials in `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` (plus
 * `AWS_SESSION_TOKEN` for temporary ones), access to the model in
 * `BEDROCK_MODEL` (default `amazon.nova-lite-v1:0`) and its region in
 * `BEDROCK_REGION` / `AWS_REGION`. Skipped when no credentials are set. Each
 * test costs a few hundred tokens.
 *
 * @module
 */

import { describe, expect, it } from 'vitest'

import type { ChatEvent } from '@molecule/api-ai'

import { createProvider } from '../provider.js'

const hasCredentials = Boolean(process.env.AWS_ACCESS_KEY_ID && process.env.AWS_SECRET_ACCESS_KEY)

/**
 * Drain an event stream into an array.
 *
 * @param events - The chat events.
 * @returns Every event, in order.
 */
async function collect(events: AsyncIterable<ChatEvent>): Promise<ChatEvent[]> {
  const out: ChatEvent[] = []
  for await (const event of events) out.push(event)
  return out
}

describe.skipIf(!hasCredentials)('Amazon Bedrock (live)', () => {
  const bedrock = createProvider({ maxTokens: 200 })

  it('answers a non-streaming request with text and usage', async () => {
    const events = await collect(
      bedrock.chat({
        stream: false,
        temperature: 0,
        messages: [{ role: 'user', content: 'What is 2 + 2? Reply with the number only.' }],
      }),
    )
    const text = events.flatMap((event) => (event.type === 'text' ? [event.content] : [])).join('')
    expect(events.find((event) => event.type === 'error')).toBeUndefined()
    expect(text).toContain('4')
    const done = events.at(-1)
    expect(done?.type).toBe('done')
    if (done?.type === 'done') {
      expect(done.usage.inputTokens).toBeGreaterThan(0)
      expect(done.provider?.traceId).toBeTruthy()
    }
  })

  it('streams a reply through the EventStream decoder', async () => {
    const events = await collect(
      bedrock.chat({
        system: 'You are terse.',
        temperature: 0,
        messages: [{ role: 'user', content: 'Name three primary colors, comma-separated.' }],
      }),
    )
    expect(events.find((event) => event.type === 'error')).toBeUndefined()
    expect(events.filter((event) => event.type === 'text').length).toBeGreaterThan(0)
    expect(events.at(-1)?.type).toBe('done')
  })

  it('calls a tool with parsed input', async () => {
    const events = await collect(
      bedrock.chat({
        temperature: 0,
        toolChoice: 'required',
        messages: [{ role: 'user', content: 'What is the weather in Paris?' }],
        tools: [
          {
            name: 'get_weather',
            description: 'Get the current weather for a city.',
            parameters: {
              type: 'object',
              properties: { city: { type: 'string', description: 'The city name' } },
              required: ['city'],
            },
            execute: async () => ({ forecast: 'sunny' }),
          },
        ],
      }),
    )
    const call = events.find((event) => event.type === 'tool_use')
    expect(call).toMatchObject({ type: 'tool_use', name: 'get_weather' })
    if (call?.type === 'tool_use') {
      expect(String((call.input as { city?: unknown }).city)).toMatch(/paris/i)
    }
  })
})
