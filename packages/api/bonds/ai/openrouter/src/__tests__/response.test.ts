/**
 * Tests for the reply parsers: usage mapping, the JSON completion and the SSE stream.
 *
 * @module
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

import type { ChatEvent } from '@molecule/api-ai'
import { trackBondFailure } from '@molecule/api-analytics'

import { parseCompletion, parseStream, parseUsage, type ResponseContext } from '../response.js'
import { collect, deltaChunk, setupEnvironment, SSE_DONE, sseData, sseResponse } from './helpers.js'

const mockTrack = vi.mocked(trackBondFailure)

let restore: () => void

beforeEach(() => {
  vi.resetAllMocks()
  restore = setupEnvironment()
})

afterEach(() => {
  restore()
})

/**
 * A fresh context for one parse.
 *
 * @param extra - Fields to add or override.
 * @returns The context.
 */
function context(extra: Partial<ResponseContext> = {}): ResponseContext {
  return {
    meta: { requestId: 'req-1', endpoint: 'https://openrouter.ai/api/v1/chat/completions' },
    ...extra,
  }
}

/**
 * Drain a synchronous iterable of events.
 *
 * @param iterable - The events.
 * @returns Every event, in order.
 */
function drain(iterable: Iterable<ChatEvent>): ChatEvent[] {
  return [...iterable]
}

const FULL_USAGE = {
  prompt_tokens: 1000,
  completion_tokens: 300,
  total_tokens: 1300,
  cost: 0.0042,
  is_byok: false,
  prompt_tokens_details: { cached_tokens: 600, cache_write_tokens: 100 },
  completion_tokens_details: { reasoning_tokens: 120 },
  cost_details: { upstream_inference_cost: 0.004 },
}

describe('parseUsage', () => {
  it('splits cached reads and writes out of the input and keeps the billing fields', () => {
    expect(parseUsage(FULL_USAGE)).toEqual({
      usage: {
        inputTokens: 300,
        outputTokens: 300,
        reasoningOutputTokens: 120,
        cacheReadInputTokens: 600,
        cacheCreationInputTokens: 100,
      },
      cost: 0.0042,
      isByok: false,
      upstreamInferenceCost: 0.004,
    })
  })

  it('reports zeros when there was no usage', () => {
    expect(parseUsage(undefined)).toEqual({
      usage: { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0 },
    })
  })

  it('ignores values that are not counts', () => {
    expect(
      parseUsage({ prompt_tokens: 'many', completion_tokens: -1, cost: Number.NaN, is_byok: 'no' }),
    ).toEqual({ usage: { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0 } })
  })

  it('never reports negative input', () => {
    expect(
      parseUsage({ prompt_tokens: 10, prompt_tokens_details: { cached_tokens: 50 } }).usage
        .inputTokens,
    ).toBe(0)
  })
})

describe('parseCompletion', () => {
  it('yields reasoning, text, tool calls and done with usage and the reply identity', () => {
    const ctx = context()
    const events = drain(
      parseCompletion(
        {
          id: 'gen-abc',
          model: 'openai/gpt-4o-mini-2024-07-18',
          provider: 'OpenAI',
          choices: [
            {
              message: {
                role: 'assistant',
                reasoning: 'Thinking it over',
                content: 'Hello!',
                tool_calls: [
                  {
                    id: 'call_1',
                    type: 'function',
                    function: { name: 'get_weather', arguments: '{"city":"Paris"}' },
                  },
                  {
                    id: 'call_2',
                    type: 'function',
                    function: { name: 'broken', arguments: '{oops' },
                  },
                ],
              },
              finish_reason: 'tool_calls',
            },
          ],
          usage: { prompt_tokens: 12, completion_tokens: 5 },
        },
        ctx,
      ),
    )
    expect(events).toEqual([
      { type: 'thinking', content: 'Thinking it over' },
      { type: 'text', content: 'Hello!' },
      { type: 'tool_use', id: 'call_1', name: 'get_weather', input: { city: 'Paris' } },
      { type: 'tool_use', id: 'call_2', name: 'broken', input: {} },
      {
        type: 'done',
        usage: { inputTokens: 12, outputTokens: 5, cacheReadInputTokens: 0 },
        provider: {
          requestId: 'req-1',
          endpoint: 'https://openrouter.ai/api/v1/chat/completions',
          responseId: 'gen-abc',
          model: 'openai/gpt-4o-mini-2024-07-18',
        },
      },
    ])
  })

  it('reads reasoning_content when an upstream passes it through', () => {
    const events = drain(
      parseCompletion(
        { choices: [{ message: { reasoning_content: 'Hmm', content: '' } }] },
        context(),
      ),
    )
    expect(events[0]).toEqual({ type: 'thinking', content: 'Hmm' })
    expect(events.map((event) => event.type)).toEqual(['thinking', 'done'])
  })

  it('reports usage and cost to onUsage', () => {
    const onUsage = vi.fn()
    drain(
      parseCompletion(
        { id: 'gen-1', model: 'm/x', provider: 'Fireworks', choices: [], usage: FULL_USAGE },
        context({ onUsage }),
      ),
    )
    expect(onUsage).toHaveBeenCalledWith({
      requestId: 'req-1',
      responseId: 'gen-1',
      model: 'm/x',
      upstreamProvider: 'Fireworks',
      usage: {
        inputTokens: 300,
        outputTokens: 300,
        reasoningOutputTokens: 120,
        cacheReadInputTokens: 600,
        cacheCreationInputTokens: 100,
      },
      cost: 0.0042,
      isByok: false,
      upstreamInferenceCost: 0.004,
    })
  })

  it('still finishes when onUsage throws', () => {
    const onUsage = vi.fn(() => {
      throw new Error('telemetry down')
    })
    const events = drain(parseCompletion({ choices: [] }, context({ onUsage })))
    expect(events.at(-1)?.type).toBe('done')
  })

  it('answers a body that is not an object with an error and records it', () => {
    expect(drain(parseCompletion(['nope'], context()))).toEqual([
      {
        type: 'error',
        message: 'AI service error. Please try again.',
        errorKey: 'ai.error.apiError',
      },
    ])
    expect(mockTrack).toHaveBeenCalledWith({
      bond: 'ai-openrouter',
      operation: 'chat',
      error: { name: 'OpenRouterInvalidResponse' },
    })
  })

  it('answers an error reported inside a 2xx body with an error event and records it', () => {
    const events = drain(
      parseCompletion({ error: { code: 429, message: 'Rate limit exceeded upstream' } }, context()),
    )
    expect(events).toEqual([
      {
        type: 'error',
        message: 'AI rate limit exceeded. Please try again shortly.',
        errorKey: 'ai.error.apiError',
      },
    ])
    expect(mockTrack).toHaveBeenCalledWith({
      bond: 'ai-openrouter',
      operation: 'chat',
      error: { name: 'OpenRouterStreamError' },
      detail: '429',
    })
  })

  it('answers finish_reason "error" with an error event', () => {
    const events = drain(
      parseCompletion(
        { choices: [{ message: { content: 'partial' }, finish_reason: 'error' }] },
        context(),
      ),
    )
    expect(events).toEqual([
      {
        type: 'error',
        message: 'AI service error. Please try again.',
        errorKey: 'ai.error.apiError',
      },
    ])
  })

  it('refuses a reply that echoes a different user', () => {
    const events = drain(
      parseCompletion({ user: 'someone-else', choices: [] }, context({ endUserId: 'me' })),
    )
    expect(events.map((event) => event.type)).toEqual(['error'])
    expect(mockTrack).toHaveBeenCalledWith({
      bond: 'ai-openrouter',
      operation: 'chat',
      error: { name: 'OpenRouterIdentityMismatch' },
    })
  })
})

describe('parseStream', () => {
  it('streams text deltas, then done with the final usage chunk', async () => {
    const onUsage = vi.fn()
    const ctx = context({ onUsage })
    const events = await collect(
      parseStream(
        sseResponse([
          sseData(deltaChunk({ role: 'assistant', content: 'Hel' }, { provider: 'OpenAI' })),
          sseData(deltaChunk({ content: 'lo' })),
          sseData({
            id: 'gen-123',
            model: 'openai/gpt-4o-mini',
            choices: [],
            usage: { prompt_tokens: 9, completion_tokens: 2, cost: 0.00001 },
          }),
          SSE_DONE,
        ]),
        ctx,
      ),
    )
    expect(events).toEqual([
      { type: 'text', content: 'Hel' },
      { type: 'text', content: 'lo' },
      { type: 'keep_alive' },
      { type: 'keep_alive' },
      {
        type: 'done',
        usage: { inputTokens: 9, outputTokens: 2, cacheReadInputTokens: 0 },
        provider: {
          requestId: 'req-1',
          endpoint: 'https://openrouter.ai/api/v1/chat/completions',
          responseId: 'gen-123',
          model: 'openai/gpt-4o-mini',
        },
      },
    ])
    expect(onUsage).toHaveBeenCalledWith(
      expect.objectContaining({ upstreamProvider: 'OpenAI', cost: 0.00001, responseId: 'gen-123' }),
    )
  })

  it("yields keep_alive for OpenRouter's processing comments", async () => {
    const events = await collect(
      parseStream(
        sseResponse([
          ': OPENROUTER PROCESSING\n\n',
          sseData(deltaChunk({ content: 'Hi' })),
          SSE_DONE,
        ]),
        context(),
      ),
    )
    expect(events.map((event) => event.type)).toEqual(['keep_alive', 'text', 'keep_alive', 'done'])
  })

  it('accepts CRLF framing, data: without a space, and a chunk split across reads', async () => {
    const line = `data:${JSON.stringify(deltaChunk({ content: 'split' }))}\r\n\r\n`
    const events = await collect(
      parseStream(sseResponse([line.slice(0, 20), line.slice(20)]), context()),
    )
    expect(events.filter((event) => event.type === 'text')).toEqual([
      { type: 'text', content: 'split' },
    ])
  })

  it('processes a final line that has no trailing newline', async () => {
    const events = await collect(
      parseStream(
        sseResponse([`data: ${JSON.stringify(deltaChunk({ content: 'tail' }))}`]),
        context(),
      ),
    )
    expect(events.map((event) => event.type)).toEqual(['keep_alive', 'text', 'done'])
  })

  it('emits reasoning deltas as thinking', async () => {
    const events = await collect(
      parseStream(sseResponse([sseData(deltaChunk({ reasoning: 'Step 1' })), SSE_DONE]), context()),
    )
    expect(events[0]).toEqual({ type: 'thinking', content: 'Step 1' })
  })

  it('streams tool calls: start once, input progress, then the parsed call', async () => {
    const events = await collect(
      parseStream(
        sseResponse([
          sseData(
            deltaChunk({
              tool_calls: [
                {
                  index: 0,
                  id: 'call_1',
                  type: 'function',
                  function: { name: 'get_weather', arguments: '' },
                },
              ],
            }),
          ),
          sseData(deltaChunk({ tool_calls: [{ index: 0, function: { arguments: '{"city":' } }] })),
          sseData(deltaChunk({ tool_calls: [{ index: 0, function: { arguments: '"Paris"}' } }] })),
          sseData(
            deltaChunk({
              tool_calls: [{ index: 1, id: 'call_2', function: { name: 'noop', arguments: '{}' } }],
            }),
          ),
          SSE_DONE,
        ]),
        context(),
      ),
    )
    expect(events.filter((event) => event.type !== 'keep_alive')).toEqual([
      { type: 'tool_use_start', id: 'call_1', name: 'get_weather' },
      { type: 'tool_input_delta', id: 'call_1', chars: 8, text: '{"city":' },
      { type: 'tool_input_delta', id: 'call_1', chars: 8, text: '"Paris"}' },
      { type: 'tool_use_start', id: 'call_2', name: 'noop' },
      { type: 'tool_input_delta', id: 'call_2', chars: 2, text: '{}' },
      { type: 'tool_use', id: 'call_1', name: 'get_weather', input: { city: 'Paris' } },
      { type: 'tool_use', id: 'call_2', name: 'noop', input: {} },
      {
        type: 'done',
        usage: { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0 },
        provider: expect.objectContaining({ requestId: 'req-1' }),
      },
    ])
  })

  it('ends on a mid-stream error with no done, records it, and reads no further', async () => {
    const events = await collect(
      parseStream(
        sseResponse([
          sseData(deltaChunk({ content: 'Partial' })),
          sseData({
            id: 'gen-123',
            object: 'chat.completion.chunk',
            provider: 'OpenAI',
            error: { code: 'server_error', message: 'Provider disconnected: overloaded' },
            choices: [{ index: 0, delta: { content: '' }, finish_reason: 'error' }],
          }),
          sseData(deltaChunk({ content: 'never shown' })),
        ]),
        context(),
      ),
    )
    expect(events).toEqual([
      { type: 'text', content: 'Partial' },
      {
        type: 'error',
        message: 'AI service is temporarily overloaded. Please try again in a moment.',
        errorKey: 'ai.error.apiError',
      },
    ])
    expect(mockTrack).toHaveBeenCalledWith({
      bond: 'ai-openrouter',
      operation: 'chat',
      error: { name: 'OpenRouterStreamError' },
      detail: 'server_error',
    })
  })

  it('treats finish_reason "error" without an error object as an error', async () => {
    const events = await collect(
      parseStream(
        sseResponse([sseData({ choices: [{ index: 0, delta: {}, finish_reason: 'error' }] })]),
        context(),
      ),
    )
    expect(events.map((event) => event.type)).toEqual(['error'])
  })

  it('refuses a stream that echoes a different request id', async () => {
    const events = await collect(
      parseStream(
        sseResponse([sseData(deltaChunk({ content: 'x' }, { request_id: 'other' }))]),
        context(),
      ),
    )
    expect(events.map((event) => event.type)).toEqual(['error'])
  })

  it('skips malformed lines', async () => {
    const events = await collect(
      parseStream(
        sseResponse(['data: {not json\n\n', sseData(deltaChunk({ content: 'ok' })), SSE_DONE]),
        context(),
      ),
    )
    expect(events.filter((event) => event.type === 'text')).toEqual([
      { type: 'text', content: 'ok' },
    ])
  })

  it('answers a response with no body with noResponseBody', async () => {
    const events = await collect(parseStream(new Response(null, { status: 200 }), context()))
    expect(events).toEqual([
      {
        type: 'error',
        message: 'No response body from OpenRouter.',
        errorKey: 'ai.error.noResponseBody',
      },
    ])
    expect(mockTrack).toHaveBeenCalledWith({
      bond: 'ai-openrouter',
      operation: 'chat',
      error: { name: 'OpenRouterNoResponseBody' },
    })
  })

  it('cancels the body when the consumer stops early', async () => {
    const cancel = vi.fn()
    const encoder = new TextEncoder()
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(sseData(deltaChunk({ content: 'first' }))))
      },
      cancel,
    })
    for await (const event of parseStream(new Response(body), context())) {
      expect(event).toEqual({ type: 'text', content: 'first' })
      break
    }
    expect(cancel).toHaveBeenCalled()
  })
})
