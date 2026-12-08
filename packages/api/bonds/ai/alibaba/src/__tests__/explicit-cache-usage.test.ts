import { afterEach, expect, it, vi } from 'vitest'

import { createProvider } from '../provider.js'
import { responsesUsage } from '../responses.js'

/**
 * Every event a chat stream yields, in order.
 *
 * @param stream - The provider's chat stream.
 * @returns The events.
 */
async function collect<T>(stream: AsyncIterable<T>): Promise<T[]> {
  const events: T[] = []
  for await (const event of stream) events.push(event)
  return events
}

afterEach(() => {
  vi.unstubAllGlobals()
})

/**
 * The final usage event of one Chat Completions call against a canned response.
 *
 * @param usage - The `usage` object the endpoint returns.
 * @param stream - Whether the response is an SSE stream.
 * @returns The `done` event's usage.
 */
async function usageOf(usage: object, stream: boolean): Promise<Record<string, unknown>> {
  const complete = { finish_reason: 'stop' }
  const message = { content: 'ok' }
  const response = stream
    ? new Response(
        [
          { choices: [{ delta: message, finish_reason: null }], usage: null },
          { choices: [], usage },
          'DONE',
        ]
          .map((chunk) => `data: ${chunk === 'DONE' ? '[DONE]' : JSON.stringify(chunk)}\n\n`)
          .join(''),
        { headers: { 'content-type': 'text/event-stream' } },
      )
    : Response.json({ choices: [{ message, ...complete }], usage })
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => response),
  )

  const provider = createProvider({ apiKey: 'fixture', baseUrl: 'https://provider.invalid' })
  const events = await collect(
    provider.chat({ messages: [{ role: 'user', content: 'Hello' }], stream }),
  )
  const done = events.at(-1)
  expect(done?.type).toBe('done')
  return (done as { usage: Record<string, unknown> }).usage
}

// The shapes below are the endpoint's own, read live on dashscope-us on
// 2026-12-07 for qwen4-max, qwen3.8-max, qwen3.8-flash and qwen3.7-max: a
// request carrying the system-block cache_control marker is billed on the
// EXPLICIT cache, and `prompt_tokens` (6044) counts the written (6025), the
// read (6025) and the fresh (19) tokens together.
const creationDetails = {
  cached_tokens: 0,
  cache_type: 'ephemeral',
  cache_creation_input_tokens: 6025,
  cache_write_tokens: 6025,
  cache_creation: { ephemeral_5m_input_tokens: 6025, ephemeral_1h_input_tokens: 0 },
  text_tokens: 6044,
}
const readDetails = {
  cached_tokens: 6025,
  cache_type: 'ephemeral',
  cache_creation_input_tokens: 0,
  cache_write_tokens: 0,
  cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 0 },
  text_tokens: 6044,
}

it.each([true, false])('reports an explicit cache WRITE separately (stream=%s)', async (stream) => {
  const usage = await usageOf(
    { prompt_tokens: 6044, completion_tokens: 2, prompt_tokens_details: creationDetails },
    stream,
  )
  // 6044 prompt tokens = 6025 written + 19 fresh: the write is metered at the
  // catalog's cache-write price, not folded into plain input.
  expect(usage).toEqual({
    inputTokens: 19,
    outputTokens: 2,
    cacheCreationInputTokens: 6025,
  })
})

it.each([true, false])(
  'reports an explicit cache READ and no write on the repeat (stream=%s)',
  async (stream) => {
    const usage = await usageOf(
      { prompt_tokens: 6044, completion_tokens: 2, prompt_tokens_details: readDetails },
      stream,
    )
    expect(usage).toEqual({ inputTokens: 19, outputTokens: 2, cacheReadInputTokens: 6025 })
  },
)

it.each([true, false])(
  'reports a partial hit as a read AND a write (stream=%s)',
  async (stream) => {
    // A longer prefix that starts with a cached one: the old part is read, the
    // new part is written, in one request.
    const usage = await usageOf(
      {
        prompt_tokens: 6044,
        completion_tokens: 2,
        prompt_tokens_details: {
          ...creationDetails,
          cached_tokens: 3000,
          cache_creation_input_tokens: 3025,
          cache_write_tokens: 3025,
        },
      },
      stream,
    )
    expect(usage).toEqual({
      inputTokens: 19,
      outputTokens: 2,
      cacheReadInputTokens: 3000,
      cacheCreationInputTokens: 3025,
    })
  },
)

it.each([true, false])('leaves the implicit cache as it was (stream=%s)', async (stream) => {
  // No marker: the endpoint reports reads only, and there is no write.
  const usage = await usageOf(
    { prompt_tokens: 100, completion_tokens: 19, prompt_tokens_details: { cached_tokens: 71 } },
    stream,
  )
  expect(usage).toEqual({ inputTokens: 29, outputTokens: 19, cacheReadInputTokens: 71 })
})

it.each([true, false])(
  'reads the write count from cache_write_tokens when the documented field is absent (stream=%s)',
  async (stream) => {
    const usage = await usageOf(
      {
        prompt_tokens: 100,
        completion_tokens: 19,
        prompt_tokens_details: { cache_write_tokens: 80 },
      },
      stream,
    )
    expect(usage).toEqual({ inputTokens: 20, outputTokens: 19, cacheCreationInputTokens: 80 })
  },
)

it('reports an explicit cache write on the Responses API', () => {
  // `input_tokens` counts the written tokens too; before 2026-12-07 they were
  // subtracted and dropped, which metered the write at nothing.
  expect(
    responsesUsage(
      { input_tokens: 6044, output_tokens: 2, input_tokens_details: { cache_write_tokens: 6025 } },
      undefined,
      0,
      false,
    ),
  ).toEqual({
    inputTokens: 19,
    outputTokens: 2,
    cacheReadInputTokens: 0,
    cacheCreationInputTokens: 6025,
  })
  // Nothing written: no write is reported at all (never a zero-priced write row).
  expect(
    responsesUsage(
      {
        input_tokens: 6044,
        output_tokens: 2,
        input_tokens_details: { cache_write_tokens: 0, cached_tokens: 6025 },
      },
      undefined,
      0,
      false,
    ),
  ).toEqual({ inputTokens: 19, outputTokens: 2, cacheReadInputTokens: 6025 })
})
