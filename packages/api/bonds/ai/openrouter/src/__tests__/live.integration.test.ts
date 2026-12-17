/**
 * Live integration tests against the real OpenRouter API. They cost money and
 * run only through `npm run test:live` (vitest.live.config.ts), and only when
 * `OPENROUTER_API_KEY` is set. `OPENROUTER_LIVE_MODEL` picks the model
 * (a small, cheap one by default).
 *
 * @module
 */

import { describe, expect, it } from 'vitest'

import type { AITool, ChatEvent } from '@molecule/api-ai'

import { listModels } from '../models.js'
import { createProvider } from '../provider.js'

const hasKey = Boolean(process.env.OPENROUTER_API_KEY)
const model = process.env.OPENROUTER_LIVE_MODEL || 'openai/gpt-4o-mini'

/**
 * Drain an async iterable into an array.
 *
 * @param iterable - The events to collect.
 * @returns Every event, in order.
 */
async function collect(iterable: AsyncIterable<ChatEvent>): Promise<ChatEvent[]> {
  const events: ChatEvent[] = []
  for await (const event of iterable) events.push(event)
  return events
}

describe.skipIf(!hasKey)('OpenRouter live API', () => {
  it('lists models', async () => {
    const models = await listModels()
    expect(models.length).toBeGreaterThan(0)
    expect(models.some((entry) => entry.id === model)).toBe(true)
  })

  it('streams a reply with usage and cost', async () => {
    const reports: number[] = []
    const provider = createProvider({
      defaultModel: model,
      onUsage: (report) => {
        if (report.cost !== undefined) reports.push(report.cost)
      },
    })
    const events = await collect(
      provider.chat({
        messages: [{ role: 'user', content: 'What is 2 + 2? Reply with the number only.' }],
        maxTokens: 16,
      }),
    )
    const text = events.flatMap((event) => (event.type === 'text' ? [event.content] : [])).join('')
    expect(text).toContain('4')
    const done = events.at(-1)
    expect(done?.type).toBe('done')
    if (done?.type === 'done') {
      expect(done.usage.inputTokens + (done.usage.cacheReadInputTokens ?? 0)).toBeGreaterThan(0)
      expect(done.usage.outputTokens).toBeGreaterThan(0)
      expect(done.provider?.responseId).toMatch(/^gen-/)
    }
    expect(reports.length).toBe(1)
  })

  it('returns a tool call', async () => {
    const tool: AITool = {
      name: 'get_weather',
      description: 'Get the current weather for a city.',
      parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
      execute: async () => ({ temperature: 20 }),
    }
    const events = await collect(
      createProvider({ defaultModel: model }).chat({
        messages: [{ role: 'user', content: 'What is the weather in Paris?' }],
        tools: [tool],
        toolChoice: { type: 'tool', name: 'get_weather' },
        maxTokens: 64,
      }),
    )
    const call = events.find((event) => event.type === 'tool_use')
    expect(call).toMatchObject({
      type: 'tool_use',
      name: 'get_weather',
      input: { city: expect.stringMatching(/paris/i) },
    })
  })
})
