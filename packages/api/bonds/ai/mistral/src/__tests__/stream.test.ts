/**
 * Tests for the streaming path of `chat()`: reading Mistral's SSE chunks into
 * events, tool calls that arrive whole or in fragments, liveness, and every
 * way a stream can end without finishing.
 *
 * @module
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { ChatEvent, ChatParams } from '@molecule/api-ai'
import { trackBondFailure } from '@molecule/api-analytics'

import { createProvider } from '../provider.js'
import {
  chunkLine,
  collect,
  FINAL_CHUNK,
  snapshotEnv,
  sseResponse,
  streamResponse,
} from './helpers.js'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

const mockFetch = vi.fn<(input: string | URL | Request, init?: RequestInit) => Promise<Response>>()
let restoreEnv: () => void

const ASK: ChatParams = { messages: [{ role: 'user', content: 'Hello' }] }
const DONE = 'data: [DONE]'

/** The `done` event a stream ending in `FINAL_CHUNK` produces. */
const doneEvent = (requestId: string): ChatEvent => ({
  type: 'done',
  usage: { inputTokens: 12, outputTokens: 7, cacheReadInputTokens: 0 },
  provider: {
    requestId,
    endpoint: 'https://api.mistral.ai/v1/chat/completions',
    responseId: 'cmpl-stream-1',
    model: 'mistral-medium-2508',
  },
})

/**
 * Streams the given SSE lines through `chat()`.
 * @param lines - The SSE lines Mistral sends.
 * @returns Every event the call yielded.
 */
async function eventsFor(lines: string[]): Promise<ChatEvent[]> {
  mockFetch.mockResolvedValue(sseResponse(lines))
  return collect(createProvider().chat({ ...ASK, requestId: 'req-1' }))
}

/**
 * Builds a delta's `tool_calls` entry.
 * @param call - The entry's fields.
 * @returns A delta carrying that one tool call.
 */
const toolDelta = (call: Record<string, unknown>): Record<string, unknown> => ({
  tool_calls: [call],
})

beforeEach(() => {
  vi.resetAllMocks()
  vi.stubGlobal('fetch', mockFetch)
  restoreEnv = snapshotEnv()
  process.env.MISTRAL_API_KEY = 'env-key'
  delete process.env.MISTRAL_MODEL
  delete process.env.MISTRAL_BASE_URL
  process.env.LOG_LEVEL = 'silent'
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  restoreEnv()
})

describe('chat() — streamed text', () => {
  it('yields each text delta, then done with the usage of the last chunk', async () => {
    const events = await eventsFor([
      chunkLine({ role: 'assistant', content: '' }),
      chunkLine({ content: 'Bon' }),
      chunkLine({ content: 'jour' }),
      FINAL_CHUNK,
      DONE,
    ])

    expect(events.filter((event) => event.type !== 'keep_alive')).toEqual([
      { type: 'text', content: 'Bon' },
      { type: 'text', content: 'jour' },
      doneEvent('req-1'),
    ])
    expect(trackBondFailure).not.toHaveBeenCalled()
  })

  it('records the trace id header of a streamed reply', async () => {
    const response = sseResponse([chunkLine({ content: 'hi' }), FINAL_CHUNK, DONE])
    response.headers.set('mistral-correlation-id', 'trace-42')
    mockFetch.mockResolvedValue(response)

    const events = await collect(createProvider().chat(ASK))

    expect(events.at(-1)).toMatchObject({ type: 'done', provider: { traceId: 'trace-42' } })
  })

  it('reassembles lines split across reads, CRLF endings and a last line with no newline', async () => {
    const first = chunkLine({ content: 'Hel' })
    mockFetch.mockResolvedValue(
      streamResponse([
        first.slice(0, 25),
        `${first.slice(25)}\r\n\r\n${chunkLine({ content: 'lo' }).replace('data: ', 'data:')}\r\n`,
        `\r\n${FINAL_CHUNK}`,
      ]),
    )

    const events = await collect(createProvider().chat({ ...ASK, requestId: 'req-1' }))

    expect(events.filter((event) => event.type !== 'keep_alive')).toEqual([
      { type: 'text', content: 'Hel' },
      { type: 'text', content: 'lo' },
      doneEvent('req-1'),
    ])
  })

  it('keeps a multi-byte character intact when a read splits it', async () => {
    const bytes = new TextEncoder().encode(
      `${chunkLine({ content: 'café ☕' })}\n\n${FINAL_CHUNK}\n\n`,
    )
    const cut = bytes.indexOf(0xe2) + 1 // inside the 3-byte "☕"
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes.slice(0, cut))
        controller.enqueue(bytes.slice(cut))
        controller.close()
      },
    })
    mockFetch.mockResolvedValue(new Response(body, { status: 200 }))

    const events = await collect(createProvider().chat(ASK))

    expect(events.find((event) => event.type === 'text')).toEqual({
      type: 'text',
      content: 'café ☕',
    })
  })

  it('yields keep_alive for a read that produces no other event', async () => {
    const events = await eventsFor([
      ': ping',
      chunkLine({ role: 'assistant', content: '' }),
      chunkLine({ content: 'hi' }),
      FINAL_CHUNK,
      DONE,
    ])

    expect(events.map((event) => event.type)).toEqual([
      'keep_alive', // the SSE comment
      'keep_alive', // the empty first delta
      'text',
      'keep_alive', // the usage chunk
      'keep_alive', // [DONE]
      'done',
    ])
  })

  it('skips a malformed line and keeps reading', async () => {
    const events = await eventsFor([
      'data: {not json',
      'data: "a string, not a chunk"',
      chunkLine({ content: 'still here' }),
      FINAL_CHUNK,
      DONE,
    ])

    expect(events.filter((event) => event.type === 'text')).toEqual([
      { type: 'text', content: 'still here' },
    ])
    expect(events.at(-1)?.type).toBe('done')
  })

  it('reads content sent as chunks: thinking deltas become thinking events', async () => {
    const events = await eventsFor([
      chunkLine({
        content: [{ type: 'thinking', thinking: [{ type: 'text', text: 'Hmm, 2+2' }] }],
      }),
      chunkLine({ content: [{ type: 'thinking', thinking: [{ type: 'text', text: ' is 4.' }] }] }),
      chunkLine({ content: [{ type: 'text', text: 'It is 4.' }] }),
      FINAL_CHUNK,
      DONE,
    ])

    expect(events.filter((event) => event.type !== 'keep_alive').slice(0, 3)).toEqual([
      { type: 'thinking', content: 'Hmm, 2+2' },
      { type: 'thinking', content: ' is 4.' },
      { type: 'text', content: 'It is 4.' },
    ])
  })

  it('reports the usage tier and cached tokens of a streamed reply', async () => {
    const events = await eventsFor([
      chunkLine({ content: 'hi' }),
      chunkLine(
        {},
        {
          usage: {
            prompt_tokens: 50,
            completion_tokens: 3,
            total_tokens: 53,
            prompt_tokens_details: { cached_tokens: 40 },
            service_tier: 'priority',
          },
        },
        'stop',
      ),
      DONE,
    ])

    expect(events.at(-1)).toMatchObject({
      type: 'done',
      usage: { inputTokens: 10, outputTokens: 3, cacheReadInputTokens: 40, speed: 'fast' },
    })
  })

  it('accepts a stream that ends on a finish reason without [DONE], or on [DONE] alone', async () => {
    expect((await eventsFor([chunkLine({ content: 'a' }), FINAL_CHUNK])).at(-1)?.type).toBe('done')
    expect((await eventsFor([chunkLine({ content: 'a' }), DONE])).at(-1)?.type).toBe('done')
  })
})

describe('chat() — streamed tool calls', () => {
  it('yields a call Mistral sends whole: start, input progress, then the call', async () => {
    const events = await eventsFor([
      chunkLine(
        toolDelta({
          id: 'aB3dE6gH9',
          index: 0,
          function: { name: 'get_weather', arguments: '{"city":"Paris"}' },
        }),
      ),
      chunkLine({}, { usage: { prompt_tokens: 12, completion_tokens: 7 } }, 'tool_calls'),
      DONE,
    ])

    expect(events.filter((event) => event.type !== 'keep_alive')).toEqual([
      { type: 'tool_use_start', id: 'aB3dE6gH9', name: 'get_weather' },
      { type: 'tool_input_delta', id: 'aB3dE6gH9', chars: 16, text: '{"city":"Paris"}' },
      { type: 'tool_use', id: 'aB3dE6gH9', name: 'get_weather', input: { city: 'Paris' } },
      doneEvent('req-1'),
    ])
  })

  it('assembles arguments streamed in fragments by index', async () => {
    const events = await eventsFor([
      chunkLine(
        toolDelta({ id: 'call00001', index: 0, function: { name: 'search', arguments: '' } }),
      ),
      chunkLine(toolDelta({ index: 0, function: { arguments: '{"q":"mis' } })),
      chunkLine(toolDelta({ index: 0, function: { arguments: 'tral"}' } })),
      FINAL_CHUNK,
      DONE,
    ])

    expect(events.filter((event) => event.type === 'tool_use_start')).toHaveLength(1)
    expect(events.filter((event) => event.type === 'tool_input_delta')).toEqual([
      { type: 'tool_input_delta', id: 'call00001', chars: 9, text: '{"q":"mis' },
      { type: 'tool_input_delta', id: 'call00001', chars: 6, text: 'tral"}' },
    ])
    expect(events.filter((event) => event.type === 'tool_use')).toEqual([
      { type: 'tool_use', id: 'call00001', name: 'search', input: { q: 'mistral' } },
    ])
  })

  it('interleaves fragments of two calls by index', async () => {
    const events = await eventsFor([
      chunkLine(toolDelta({ id: 'call0000A', index: 0, function: { name: 'a', arguments: '' } })),
      chunkLine(toolDelta({ id: 'call0000B', index: 1, function: { name: 'b', arguments: '' } })),
      chunkLine(toolDelta({ index: 1, function: { arguments: '{"n":2}' } })),
      chunkLine(toolDelta({ index: 0, function: { arguments: '{"n":1}' } })),
      FINAL_CHUNK,
      DONE,
    ])

    expect(events.filter((event) => event.type === 'tool_use')).toEqual([
      { type: 'tool_use', id: 'call0000A', name: 'a', input: { n: 1 } },
      { type: 'tool_use', id: 'call0000B', name: 'b', input: { n: 2 } },
    ])
  })

  it('keeps parallel calls apart when Mistral gives every one index 0', async () => {
    const events = await eventsFor([
      chunkLine({
        tool_calls: [
          { id: 'aaaaaaaa1', index: 0, function: { name: 'get_weather', arguments: '{"c":"A"}' } },
          { id: 'aaaaaaaa2', index: 0, function: { name: 'get_weather', arguments: '{"c":"B"}' } },
        ],
      }),
      chunkLine(toolDelta({ id: 'aaaaaaaa3', function: { name: 'get_time', arguments: '{}' } })),
      FINAL_CHUNK,
      DONE,
    ])

    expect(events.filter((event) => event.type === 'tool_use')).toEqual([
      { type: 'tool_use', id: 'aaaaaaaa1', name: 'get_weather', input: { c: 'A' } },
      { type: 'tool_use', id: 'aaaaaaaa2', name: 'get_weather', input: { c: 'B' } },
      { type: 'tool_use', id: 'aaaaaaaa3', name: 'get_time', input: {} },
    ])
  })

  it('mints distinct ids for calls that arrive without one', async () => {
    const events = await eventsFor([
      chunkLine(toolDelta({ function: { name: 'a', arguments: '{"n":1}' } })),
      chunkLine(toolDelta({ id: 'null', function: { name: 'b', arguments: '{"n":2}' } })),
      FINAL_CHUNK,
      DONE,
    ])

    const calls = events.filter((event) => event.type === 'tool_use')
    expect(calls.map((call) => [call.name, call.input])).toEqual([
      ['a', { n: 1 }],
      ['b', { n: 2 }],
    ])
    expect(calls[0].id).toMatch(/^[a-zA-Z0-9]{9}$/)
    expect(calls[1].id).toMatch(/^[a-zA-Z0-9]{9}$/)
    expect(calls[0].id).not.toBe(calls[1].id)
    // The start and progress events carry the same minted id as the call.
    expect(events.filter((event) => event.type === 'tool_use_start').map((e) => e.id)).toEqual(
      calls.map((call) => call.id),
    )
    expect(events.filter((event) => event.type === 'tool_input_delta').map((e) => e.id)).toEqual(
      calls.map((call) => call.id),
    )
  })

  it('reads arguments sent as an object', async () => {
    const events = await eventsFor([
      chunkLine(
        toolDelta({ id: 'aaaaaaaa1', function: { name: 'a', arguments: { city: 'Lyon' } } }),
      ),
      FINAL_CHUNK,
      DONE,
    ])

    expect(events.filter((event) => event.type === 'tool_use')).toEqual([
      { type: 'tool_use', id: 'aaaaaaaa1', name: 'a', input: { city: 'Lyon' } },
    ])
  })

  it('falls back to an empty input when streamed arguments are not valid JSON', async () => {
    const events = await eventsFor([
      chunkLine(toolDelta({ id: 'aaaaaaaa1', function: { name: 'a', arguments: '{"city":' } })),
      FINAL_CHUNK,
      DONE,
    ])

    expect(events.filter((event) => event.type === 'tool_use')).toEqual([
      { type: 'tool_use', id: 'aaaaaaaa1', name: 'a', input: {} },
    ])
  })

  it('yields text and a tool call from the same reply, text first', async () => {
    const events = await eventsFor([
      chunkLine({ content: 'Let me check.' }),
      chunkLine(toolDelta({ id: 'aaaaaaaa1', function: { name: 'a', arguments: '{}' } })),
      FINAL_CHUNK,
      DONE,
    ])

    expect(
      events.filter((event) => event.type !== 'keep_alive').map((event) => event.type),
    ).toEqual(['text', 'tool_use_start', 'tool_input_delta', 'tool_use', 'done'])
  })
})

describe('chat() — streams that do not finish', () => {
  const GENERIC: ChatEvent = {
    type: 'error',
    message: 'AI service error. Please try again.',
    errorKey: 'ai.error.apiError',
  }

  it('ends on a mid-stream error object with a rate-limit message and no done', async () => {
    let cancelled = false
    mockFetch.mockResolvedValue(
      streamResponse(
        [
          `${chunkLine({ content: 'partial' })}\n\n`,
          `data: ${JSON.stringify({ object: 'error', message: 'Rate limit exceeded', type: 'rate_limited', code: '1300' })}\n\n`,
          `${chunkLine({ content: ' never sent' })}\n\n`,
        ],
        () => {
          cancelled = true
        },
      ),
    )

    const events = await collect(createProvider().chat(ASK))

    expect(events).toEqual([
      { type: 'text', content: 'partial' },
      {
        type: 'error',
        message: 'AI rate limit exceeded. Please try again shortly.',
        errorKey: 'ai.error.apiError',
      },
    ])
    expect(cancelled).toBe(true)
    expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
      bond: 'ai-mistral',
      operation: 'chat',
      error: { name: 'MistralStreamError' },
      detail: '1300',
    })
  })

  it('reads an OpenAI-style { error } object as an overload', async () => {
    const events = await eventsFor([
      chunkLine({ content: 'partial' }),
      `data: ${JSON.stringify({ error: { message: 'Service unavailable', type: 'overloaded' } })}`,
      DONE,
    ])

    expect(events.at(-1)).toEqual({
      type: 'error',
      message: 'AI service is temporarily overloaded. Please try again in a moment.',
      errorKey: 'ai.error.apiError',
    })
    expect(events.some((event) => event.type === 'done')).toBe(false)
  })

  it('ends with an error when Mistral finishes the stream with finish_reason error', async () => {
    const events = await eventsFor([
      chunkLine({ content: 'partial' }),
      chunkLine({}, {}, 'error'),
      DONE,
    ])

    expect(events).toEqual([{ type: 'text', content: 'partial' }, GENERIC])
    expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
      bond: 'ai-mistral',
      operation: 'chat',
      error: { name: 'MistralGenerationError' },
    })
  })

  it('reports a stream that closes before the reply finished, instead of done', async () => {
    const events = await eventsFor([
      chunkLine({ content: 'cut off mid-sen' }),
      chunkLine(toolDelta({ id: 'aaaaaaaa1', function: { name: 'a', arguments: '{}' } })),
    ])

    expect(events.at(-1)).toEqual(GENERIC)
    expect(events.some((event) => event.type === 'done' || event.type === 'tool_use')).toBe(false)
    expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
      bond: 'ai-mistral',
      operation: 'chat',
      error: { name: 'MistralStreamTruncated' },
    })
  })

  it('reports an empty 200 stream as truncated', async () => {
    expect(await eventsFor([])).toEqual([GENERIC])
  })

  it('reports a body that dies mid-stream as an error event', async () => {
    const encoder = new TextEncoder()
    let reads = 0
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (reads++ === 0)
          controller.enqueue(encoder.encode(`${chunkLine({ content: 'par' })}\n\n`))
        else controller.error(new TypeError('terminated'))
      },
    })
    mockFetch.mockResolvedValue(new Response(body, { status: 200 }))

    const events = await collect(createProvider().chat(ASK))

    expect(events).toEqual([{ type: 'text', content: 'par' }, GENERIC])
    expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
      bond: 'ai-mistral',
      operation: 'chat',
      error: { name: 'MistralStreamInterrupted' },
    })
  })

  it("rethrows the caller's abort when it cuts the stream, with no telemetry", async () => {
    const controller = new AbortController()
    const reason = new Error('user stopped the reply')
    const encoder = new TextEncoder()
    let reads = 0
    const body = new ReadableStream<Uint8Array>({
      pull(streamController) {
        if (reads++ === 0) {
          streamController.enqueue(encoder.encode(`${chunkLine({ content: 'par' })}\n\n`))
        } else {
          controller.abort(reason)
          streamController.error(reason)
        }
      },
    })
    mockFetch.mockResolvedValue(new Response(body, { status: 200 }))

    await expect(
      collect(createProvider().chat({ ...ASK, signal: controller.signal })),
    ).rejects.toBe(reason)
    expect(trackBondFailure).not.toHaveBeenCalled()
  })

  it('reports a 200 response that has no body', async () => {
    mockFetch.mockResolvedValue(new Response(null, { status: 200 }))

    expect(await collect(createProvider().chat(ASK))).toEqual([
      {
        type: 'error',
        message: 'No response body from Mistral.',
        errorKey: 'ai.error.noResponseBody',
      },
    ])
    expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
      bond: 'ai-mistral',
      operation: 'chat',
      error: { name: 'MistralNoResponseBody' },
    })
  })

  it('cancels the body when the consumer stops reading early', async () => {
    let cancelled = false
    mockFetch.mockResolvedValue(
      streamResponse(
        [`${chunkLine({ content: 'one' })}\n\n`, `${chunkLine({ content: 'two' })}\n\n`],
        () => {
          cancelled = true
        },
      ),
    )

    for await (const event of createProvider().chat(ASK)) {
      if (event.type === 'text') break
    }

    expect(cancelled).toBe(true)
    expect(trackBondFailure).not.toHaveBeenCalled()
  })

  it('reports reasoningOutputTokens when completion_tokens_details.reasoning_tokens is present', async () => {
    const events = await eventsFor([
      chunkLine({ content: [{ type: 'thinking', thinking: [{ type: 'text', text: 'hmm' }] }] }),
      chunkLine({ content: [{ type: 'text', text: 'ok' }] }),
      `data: ${JSON.stringify({
        id: 'cmpl-reason-1',
        model: 'mistral-5-flash',
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        usage: {
          prompt_tokens: 100,
          completion_tokens: 60,
          prompt_tokens_details: { cached_tokens: 64 },
          completion_tokens_details: { reasoning_tokens: 45 },
          service_tier: 'standard',
        },
      })}`,
      DONE,
    ])

    expect(events.filter((event) => event.type !== 'keep_alive')).toEqual([
      { type: 'thinking', content: 'hmm' },
      { type: 'text', content: 'ok' },
      {
        type: 'done',
        usage: {
          inputTokens: 36,
          outputTokens: 60,
          reasoningOutputTokens: 45,
          cacheReadInputTokens: 64,
          speed: 'standard',
        },
        provider: {
          requestId: 'req-1',
          endpoint: 'https://api.mistral.ai/v1/chat/completions',
          responseId: 'cmpl-reason-1',
          model: 'mistral-5-flash',
        },
      },
    ])
  })
})
