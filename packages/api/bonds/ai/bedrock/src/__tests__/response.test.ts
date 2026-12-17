/**
 * Tests for turning Converse responses and ConverseStream bodies into chat events.
 *
 * @module
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

import { trackBondFailure } from '@molecule/api-analytics'

import { BedrockEventStreamError } from '../errors.js'
import { BEDROCK_REASONING_SIGNATURE_PREFIX } from '../request.js'
import {
  type ConverseResponseContext,
  parseConverseResponse,
  parseConverseStream,
  toTokenUsage,
} from '../response.js'
import {
  collect,
  concatFrames,
  encodeFrame,
  eventFrame,
  exceptionFrame,
  streamResponse,
  textReplyFrames,
} from './helpers.js'

const mockTrack = vi.mocked(trackBondFailure)

const context = (): ConverseResponseContext => ({
  meta: { requestId: 'req-1', endpoint: 'https://h/model/m/converse', traceId: 'aws-req-1' },
  operation: 'chat',
})

beforeEach(() => {
  vi.resetAllMocks()
  process.env.LOG_LEVEL = 'silent'
})

describe('toTokenUsage', () => {
  it('maps Converse usage, cache writes to cacheCreationInputTokens', () => {
    expect(
      toTokenUsage({
        inputTokens: 10,
        outputTokens: 5,
        totalTokens: 115,
        cacheReadInputTokens: 60,
        cacheWriteInputTokens: 40,
      }),
    ).toEqual({
      inputTokens: 10,
      outputTokens: 5,
      cacheReadInputTokens: 60,
      cacheCreationInputTokens: 40,
    })
  })

  it('reports zeros for missing or invalid counts', () => {
    expect(toTokenUsage(undefined)).toEqual({ inputTokens: 0, outputTokens: 0 })
    expect(toTokenUsage({ inputTokens: -1, outputTokens: 'x', cacheReadInputTokens: NaN })).toEqual(
      {
        inputTokens: 0,
        outputTokens: 0,
      },
    )
  })
})

describe('parseConverseResponse', () => {
  it('yields reasoning, text and tool calls in content order, then done', () => {
    const events = [
      ...parseConverseResponse(
        {
          output: {
            message: {
              role: 'assistant',
              content: [
                { reasoningContent: { reasoningText: { text: 'Think.', signature: 'sig-1' } } },
                { text: 'Let me check.' },
                { text: '' },
                { toolUse: { toolUseId: 'tu_1', name: 'get_weather', input: { city: 'Paris' } } },
                {
                  toolUse: {
                    toolUseId: 'srv_1',
                    name: 'nova_grounding',
                    input: {},
                    type: 'server_tool_use',
                  },
                },
                { toolUse: { toolUseId: 'tu_2', name: 'noop', input: 'oops' } },
                'not a block',
              ],
            },
          },
          stopReason: 'tool_use',
          usage: { inputTokens: 20, outputTokens: 8, totalTokens: 28 },
        },
        context(),
      ),
    ]

    expect(events).toEqual([
      { type: 'thinking', content: 'Think.' },
      { type: 'text', content: 'Let me check.' },
      {
        type: 'tool_use',
        id: 'tu_1',
        name: 'get_weather',
        input: { city: 'Paris' },
        signature: `${BEDROCK_REASONING_SIGNATURE_PREFIX}sig-1`,
      },
      {
        type: 'tool_use',
        id: 'tu_2',
        name: 'noop',
        input: {},
        signature: `${BEDROCK_REASONING_SIGNATURE_PREFIX}sig-1`,
      },
      {
        type: 'done',
        usage: { inputTokens: 20, outputTokens: 8 },
        provider: {
          requestId: 'req-1',
          endpoint: 'https://h/model/m/converse',
          traceId: 'aws-req-1',
        },
      },
    ])
  })

  it('yields an error event (and reports it) for a body without output.message.content', () => {
    for (const body of [null, {}, { output: {} }, { output: { message: { content: 'x' } } }]) {
      expect([...parseConverseResponse(body, context())]).toEqual([
        {
          type: 'error',
          message: 'AI service error. Please try again.',
          errorKey: 'ai.error.apiError',
        },
      ])
    }
    expect(mockTrack).toHaveBeenCalledWith({
      bond: 'ai-bedrock',
      operation: 'chat',
      error: { name: 'BedrockMalformedResponse' },
    })
  })
})

describe('parseConverseStream', () => {
  it('streams text, then usage, then done', async () => {
    const events = await collect(parseConverseStream(streamResponse(textReplyFrames()), context()))

    expect(events).toEqual([
      { type: 'keep_alive' },
      { type: 'text', content: 'Hello' },
      { type: 'text', content: ' world' },
      { type: 'keep_alive' },
      { type: 'keep_alive' },
      { type: 'usage', usage: { inputTokens: 12, outputTokens: 3 } },
      {
        type: 'done',
        usage: { inputTokens: 12, outputTokens: 3 },
        provider: {
          requestId: 'req-1',
          endpoint: 'https://h/model/m/converse',
          traceId: 'aws-req-1',
        },
      },
    ])
  })

  it('streams a tool call: start, input progress, then the parsed call with the reasoning signature', async () => {
    const frames = [
      eventFrame('messageStart', { role: 'assistant' }),
      eventFrame('contentBlockDelta', {
        contentBlockIndex: 0,
        delta: { reasoningContent: { text: 'Need weather.' } },
      }),
      eventFrame('contentBlockDelta', {
        contentBlockIndex: 0,
        delta: { reasoningContent: { signature: 'sig-xyz' } },
      }),
      eventFrame('contentBlockStop', { contentBlockIndex: 0 }),
      eventFrame('contentBlockStart', {
        contentBlockIndex: 1,
        start: { toolUse: { toolUseId: 'tu_1', name: 'get_weather' } },
      }),
      eventFrame('contentBlockDelta', {
        contentBlockIndex: 1,
        delta: { toolUse: { input: '{"city":' } },
      }),
      eventFrame('contentBlockDelta', {
        contentBlockIndex: 1,
        delta: { toolUse: { input: '"Paris"}' } },
      }),
      eventFrame('contentBlockStop', { contentBlockIndex: 1 }),
      eventFrame('messageStop', { stopReason: 'tool_use' }),
      eventFrame('metadata', {
        usage: { inputTokens: 5, outputTokens: 7, cacheReadInputTokens: 100 },
      }),
    ]

    const events = await collect(
      parseConverseStream(streamResponse([concatFrames(frames)]), context()),
    )

    expect(events).toEqual([
      { type: 'thinking', content: 'Need weather.' },
      { type: 'tool_use_start', id: 'tu_1', name: 'get_weather' },
      { type: 'tool_input_delta', id: 'tu_1', chars: 8, text: '{"city":' },
      { type: 'tool_input_delta', id: 'tu_1', chars: 8, text: '"Paris"}' },
      {
        type: 'tool_use',
        id: 'tu_1',
        name: 'get_weather',
        input: { city: 'Paris' },
        signature: `${BEDROCK_REASONING_SIGNATURE_PREFIX}sig-xyz`,
      },
      { type: 'usage', usage: { inputTokens: 5, outputTokens: 7, cacheReadInputTokens: 100 } },
      expect.objectContaining({
        type: 'done',
        usage: { inputTokens: 5, outputTokens: 7, cacheReadInputTokens: 100 },
      }),
    ])
  })

  it('uses an empty input for a tool with no or malformed input, and hides server tools', async () => {
    const frames = [
      eventFrame('contentBlockStart', {
        contentBlockIndex: 0,
        start: { toolUse: { toolUseId: 'a', name: 'noargs' } },
      }),
      eventFrame('contentBlockStop', { contentBlockIndex: 0 }),
      eventFrame('contentBlockStart', {
        contentBlockIndex: 1,
        start: { toolUse: { toolUseId: 'b', name: 'bad' } },
      }),
      eventFrame('contentBlockDelta', {
        contentBlockIndex: 1,
        delta: { toolUse: { input: '{"x":' } },
      }),
      eventFrame('contentBlockStop', { contentBlockIndex: 1 }),
      eventFrame('contentBlockStart', {
        contentBlockIndex: 2,
        start: { toolUse: { toolUseId: 's', name: 'nova_grounding', type: 'server_tool_use' } },
      }),
      eventFrame('contentBlockDelta', {
        contentBlockIndex: 2,
        delta: { toolUse: { input: '{}' } },
      }),
      eventFrame('contentBlockStop', { contentBlockIndex: 2 }),
      eventFrame('messageStop', { stopReason: 'end_turn' }),
    ]

    const events = await collect(
      parseConverseStream(streamResponse([concatFrames(frames)]), context()),
    )
    const visible = events.filter((event) => event.type !== 'keep_alive' && event.type !== 'done')

    expect(visible).toEqual([
      { type: 'tool_use_start', id: 'a', name: 'noargs' },
      { type: 'tool_use', id: 'a', name: 'noargs', input: {} },
      { type: 'tool_use_start', id: 'b', name: 'bad' },
      { type: 'tool_input_delta', id: 'b', chars: 5, text: '{"x":' },
      { type: 'tool_use', id: 'b', name: 'bad', input: {} },
    ])
    expect(events.at(-1)).toMatchObject({
      type: 'done',
      usage: { inputTokens: 0, outputTokens: 0 },
    })
  })

  it('surfaces a tool block Bedrock never closed', async () => {
    const frames = [
      eventFrame('contentBlockStart', {
        contentBlockIndex: 0,
        start: { toolUse: { toolUseId: 'a', name: 't' } },
      }),
      eventFrame('contentBlockDelta', {
        contentBlockIndex: 0,
        delta: { toolUse: { input: '{"k":1}' } },
      }),
      eventFrame('messageStop', { stopReason: 'tool_use' }),
    ]
    const events = await collect(
      parseConverseStream(streamResponse([concatFrames(frames)]), context()),
    )
    expect(events.slice(-2)).toEqual([
      { type: 'tool_use', id: 'a', name: 't', input: { k: 1 } },
      expect.objectContaining({ type: 'done' }),
    ])
  })

  it('yields keep_alive for every chunk that completes no content event', async () => {
    const frame = eventFrame('contentBlockDelta', { contentBlockIndex: 0, delta: { text: 'Hi' } })
    const chunks = [
      frame.subarray(0, 5),
      frame.subarray(5, 30),
      frame.subarray(30),
      eventFrame('messageStop', { stopReason: 'end_turn' }),
      encodeFrame({ ':message-type': 'unknown-kind' }, ''),
    ]
    const events = await collect(parseConverseStream(streamResponse(chunks), context()))
    expect(events.map((event) => event.type)).toEqual([
      'keep_alive',
      'keep_alive',
      'text',
      'keep_alive',
      'keep_alive',
      'done',
    ])
  })

  it.each([
    ['throttlingException', 'AI rate limit exceeded. Please try again shortly.'],
    [
      'serviceUnavailableException',
      'AI service is temporarily overloaded. Please try again in a moment.',
    ],
    ['modelStreamErrorException', 'AI service error. Please try again.'],
    ['validationException', 'AI service error. Please try again.'],
  ])('ends on a %s frame with an error event and no done', async (exceptionType, message) => {
    const frames = [
      eventFrame('contentBlockDelta', { contentBlockIndex: 0, delta: { text: 'Partial' } }),
      exceptionFrame(exceptionType, 'Too many tokens, please wait'),
      eventFrame('messageStop', { stopReason: 'end_turn' }),
    ]
    const events = await collect(parseConverseStream(streamResponse(frames), context()))

    expect(events).toEqual([
      { type: 'text', content: 'Partial' },
      { type: 'error', message, errorKey: 'ai.error.apiError' },
    ])
    const name = `BedrockStream${exceptionType.charAt(0).toUpperCase()}${exceptionType.slice(1)}`
    expect(mockTrack).toHaveBeenCalledWith({
      bond: 'ai-bedrock',
      operation: 'chat',
      error: { name },
    })
  })

  it('treats a generic EventStream error frame as an error', async () => {
    const frame = encodeFrame(
      { ':message-type': 'error', ':error-code': 'InternalFailure', ':error-message': 'boom' },
      '',
    )
    const events = await collect(parseConverseStream(streamResponse([frame]), context()))
    expect(events).toEqual([
      {
        type: 'error',
        message: 'AI service error. Please try again.',
        errorKey: 'ai.error.apiError',
      },
    ])
    expect(mockTrack).toHaveBeenCalledWith({
      bond: 'ai-bedrock',
      operation: 'chat',
      error: { name: 'BedrockStreamInternalFailure' },
    })
  })

  it('yields an error (and reports it) when the stream ends before messageStop', async () => {
    const frames = textReplyFrames().slice(0, 3)
    const events = await collect(parseConverseStream(streamResponse(frames), context()))
    expect(events.at(-1)).toEqual({
      type: 'error',
      message: 'AI service error. Please try again.',
      errorKey: 'ai.error.apiError',
    })
    expect(events.some((event) => event.type === 'done')).toBe(false)
    expect(mockTrack).toHaveBeenCalledWith({
      bond: 'ai-bedrock',
      operation: 'chat',
      error: { name: 'BedrockStreamTruncated' },
    })
  })

  it('yields an error when the stream ends inside a frame', async () => {
    const all = concatFrames(textReplyFrames())
    const events = await collect(
      parseConverseStream(streamResponse([all.subarray(0, all.length - 3)]), context()),
    )
    expect(events.at(-1)).toMatchObject({ type: 'error' })
    expect(mockTrack).toHaveBeenCalledWith(
      expect.objectContaining({ error: { name: 'BedrockStreamTruncated' } }),
    )
  })

  it('throws BedrockEventStreamError for a corrupt frame or a non-JSON event payload', async () => {
    const corrupt = eventFrame('contentBlockDelta', { contentBlockIndex: 0, delta: { text: 'Hi' } })
    corrupt[corrupt.length - 1] ^= 0xff
    await expect(
      collect(parseConverseStream(streamResponse([corrupt]), context())),
    ).rejects.toThrow(BedrockEventStreamError)

    const notJson = encodeFrame(
      { ':message-type': 'event', ':event-type': 'contentBlockDelta' },
      'nope',
    )
    await expect(
      collect(parseConverseStream(streamResponse([notJson]), context())),
    ).rejects.toThrow(/contentBlockDelta payload is not a JSON object/)
  })

  it('ignores event types it does not use, without reading their payloads', async () => {
    const frames = [
      encodeFrame({ ':message-type': 'event', ':event-type': 'messageStart' }, 'not json'),
      encodeFrame({ ':message-type': 'event', ':event-type': 'somethingNew' }, 'not json'),
      encodeFrame({ ':message-type': 'event' }, 'no event type'),
      eventFrame('contentBlockDelta', { contentBlockIndex: 0, delta: { text: 'ok' } }),
      eventFrame('messageStop', { stopReason: 'end_turn' }),
    ]
    const events = await collect(parseConverseStream(streamResponse(frames), context()))
    expect(events.map((event) => event.type)).toEqual([
      'keep_alive',
      'keep_alive',
      'keep_alive',
      'text',
      'keep_alive',
      'done',
    ])
  })

  it('yields a noResponseBody error when the response has no body', async () => {
    const events = await collect(
      parseConverseStream(new Response(null, { status: 200 }), context()),
    )
    expect(events).toEqual([
      {
        type: 'error',
        message: 'No response body from Amazon Bedrock.',
        errorKey: 'ai.error.noResponseBody',
      },
    ])
  })

  it('cancels the body when the consumer stops early', async () => {
    let cancelled = false
    const frames = textReplyFrames()
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const frame of frames) controller.enqueue(frame)
      },
      cancel() {
        cancelled = true
      },
    })
    for await (const event of parseConverseStream(new Response(body), context())) {
      if (event.type === 'text') break
    }
    expect(cancelled).toBe(true)
  })
})
