/**
 * Tests for the Amazon Bedrock `AIProvider`: request shape, signing, lazy
 * configuration, streaming and non-streaming replies, retries, and every
 * failure path. No network: `fetch` is stubbed.
 *
 * @module
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

import type { AiRateLimitEvent, ChatParams } from '@molecule/api-ai'
import { trackBondFailure } from '@molecule/api-analytics'

import { BEDROCK_DEFAULT_MODEL } from '../constants.js'
import { BedrockAIProvider, createProvider, provider } from '../provider.js'
import { buildConverseRequest } from '../request.js'
import { signAwsRequest } from '../sigv4.js'
import {
  collect,
  eventFrame,
  exceptionFrame,
  fetchCall,
  jsonResponse,
  mockFetch,
  setupEnvironment,
  streamResponse,
  TEST_ACCESS_KEY_ID,
  TEST_SECRET_ACCESS_KEY,
  textReplyFrames,
} from './helpers.js'

const mockTrack = vi.mocked(trackBondFailure)

const hello: ChatParams = { messages: [{ role: 'user', content: 'Hello' }], requestId: 'req-1' }

const converseBody = {
  output: { message: { role: 'assistant', content: [{ text: 'Hi there' }] } },
  stopReason: 'end_turn',
  usage: { inputTokens: 4, outputTokens: 2, totalTokens: 6 },
  metrics: { latencyMs: 50 },
}

const API_ERROR = {
  type: 'error',
  message: 'AI service error. Please try again.',
  errorKey: 'ai.error.apiError',
}

let restore: () => void
beforeEach(() => {
  vi.resetAllMocks()
  restore = setupEnvironment()
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  restore()
})

describe('provider export', () => {
  it('is a typed AIProvider named bedrock, created without reading any secret', () => {
    expect(provider).toBeInstanceOf(BedrockAIProvider)
    expect(provider.name).toBe('bedrock')
    expect(typeof provider.chat).toBe('function')
    expect(createProvider()).toBeInstanceOf(BedrockAIProvider)
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('reads credentials from the environment at call time, not import time', async () => {
    process.env.AWS_ACCESS_KEY_ID = 'AKIASETLATER'
    mockFetch.mockResolvedValueOnce(streamResponse(textReplyFrames()))
    await collect(provider.chat(hello))
    expect(fetchCall().headers.authorization).toContain('Credential=AKIASETLATER/')
  })
})

describe('chat — streaming (default)', () => {
  it('POSTs a signed ConverseStream request with the exact URL, headers and payload', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-12-17T10:20:30Z'))
    mockFetch.mockResolvedValueOnce(
      streamResponse(textReplyFrames(), { 'x-amzn-requestid': 'aws-request-1' }),
    )
    const params: ChatParams = {
      ...hello,
      system: 'Be brief.',
      temperature: 0.3,
      maxTokens: 256,
      stop: ['END'],
    }

    const events = await collect(createProvider().chat(params))

    const expectedUrl =
      'https://bedrock-runtime.us-east-1.amazonaws.com/model/amazon.nova-lite-v1%3A0/converse-stream'
    const call = fetchCall()
    expect(call.url).toBe(expectedUrl)
    expect(call.init.method).toBe('POST')
    expect(call.init.redirect).toBe('error')
    expect(call.body).toEqual({
      messages: [{ role: 'user', content: [{ text: 'Hello' }] }],
      system: [{ text: 'Be brief.' }],
      inferenceConfig: { maxTokens: 256, temperature: 0.3, stopSequences: ['END'] },
      requestMetadata: { molRequestId: 'req-1' },
    })
    const body = JSON.stringify(
      buildConverseRequest(params, { maxTokens: 256, temperature: 0.3, requestId: 'req-1' }),
    )
    expect(call.init.body).toBe(body)
    expect(call.headers).toEqual(
      signAwsRequest(
        {
          method: 'POST',
          url: expectedUrl,
          headers: { 'content-type': 'application/json', 'x-mol-request-id': 'req-1' },
          body,
        },
        {
          credentials: { accessKeyId: TEST_ACCESS_KEY_ID, secretAccessKey: TEST_SECRET_ACCESS_KEY },
          region: 'us-east-1',
          service: 'bedrock',
          date: new Date('2026-12-17T10:20:30Z'),
        },
      ),
    )
    expect(call.headers.authorization).toMatch(
      /^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/20261217\/us-east-1\/bedrock\/aws4_request, SignedHeaders=content-type;host;x-amz-date;x-mol-request-id, Signature=[0-9a-f]{64}$/,
    )

    expect(events.filter((event) => event.type === 'text')).toEqual([
      { type: 'text', content: 'Hello' },
      { type: 'text', content: ' world' },
    ])
    expect(events.at(-1)).toEqual({
      type: 'done',
      usage: { inputTokens: 12, outputTokens: 3 },
      provider: { requestId: 'req-1', endpoint: expectedUrl, traceId: 'aws-request-1' },
    })
    expect(mockTrack).not.toHaveBeenCalled()
  })

  it('signs temporary credentials with the session token', async () => {
    process.env.AWS_SESSION_TOKEN = 'FwoGZXIvYXdzEXAMPLE'
    mockFetch.mockResolvedValueOnce(streamResponse(textReplyFrames()))
    await collect(provider.chat(hello))
    const { headers } = fetchCall()
    expect(headers['x-amz-security-token']).toBe('FwoGZXIvYXdzEXAMPLE')
    expect(headers.authorization).toContain('x-amz-security-token')
  })

  it('mints a request id when the caller passes none', async () => {
    mockFetch.mockResolvedValueOnce(streamResponse(textReplyFrames()))
    const events = await collect(provider.chat({ messages: [{ role: 'user', content: 'Hi' }] }))
    const id = fetchCall().headers['x-mol-request-id']
    expect(id).toMatch(/^[0-9a-f-]{36}$/)
    expect(fetchCall().body.requestMetadata).toEqual({ molRequestId: id })
    expect(events.at(-1)).toMatchObject({ type: 'done', provider: { requestId: id } })
  })

  it('uses the model, region and base URL from config, then env, then defaults', async () => {
    mockFetch.mockImplementation(async () => streamResponse(textReplyFrames()))

    await collect(provider.chat(hello))
    expect(fetchCall(0).url).toContain(`/model/${encodeURIComponent(BEDROCK_DEFAULT_MODEL)}/`)

    process.env.BEDROCK_MODEL = 'mistral.mistral-large-2407-v1:0'
    process.env.AWS_REGION = 'eu-west-3'
    await collect(provider.chat(hello))
    expect(fetchCall(1).url).toBe(
      'https://bedrock-runtime.eu-west-3.amazonaws.com/model/mistral.mistral-large-2407-v1%3A0/converse-stream',
    )
    expect(fetchCall(1).headers.authorization).toContain('/eu-west-3/bedrock/aws4_request')

    process.env.BEDROCK_BASE_URL = 'https://proxy.example.com/aws/'
    await collect(provider.chat({ ...hello, model: 'us.amazon.nova-pro-v1:0' }))
    expect(fetchCall(2).url).toBe(
      'https://proxy.example.com/aws/model/us.amazon.nova-pro-v1%3A0/converse-stream',
    )

    await collect(
      createProvider({
        region: 'ap-northeast-1',
        baseUrl: 'https://vpce.example.com',
        defaultModel: 'm',
      }).chat(hello),
    )
    expect(fetchCall(3).url).toBe('https://vpce.example.com/model/m/converse-stream')
    expect(fetchCall(3).headers.authorization).toContain('/ap-northeast-1/bedrock/aws4_request')
  })

  it('applies config maxTokens and temperature when the call sets none', async () => {
    mockFetch.mockResolvedValueOnce(streamResponse(textReplyFrames()))
    await collect(createProvider({ maxTokens: 777, temperature: 0.1 }).chat(hello))
    expect(fetchCall().body.inferenceConfig).toEqual({ maxTokens: 777, temperature: 0.1 })
  })

  it('does not send serverTools', async () => {
    mockFetch.mockResolvedValueOnce(streamResponse(textReplyFrames()))
    await collect(
      provider.chat({ ...hello, serverTools: [{ type: 'web_search', name: 'web_search' }] }),
    )
    expect(JSON.stringify(fetchCall().body)).not.toContain('web_search')
  })

  it('yields an error event and reports it when a frame fails its checksum', async () => {
    const corrupt = eventFrame('contentBlockDelta', { contentBlockIndex: 0, delta: { text: 'Hi' } })
    corrupt[corrupt.length - 1] ^= 0xff
    mockFetch.mockResolvedValueOnce(streamResponse([corrupt]))

    const events = await collect(provider.chat(hello))
    expect(events).toEqual([API_ERROR])
    expect(mockTrack).toHaveBeenCalledWith({
      bond: 'ai-bedrock',
      operation: 'chat',
      error: { name: 'BedrockEventStreamInvalid' },
    })
  })

  it('yields an error event when the body dies mid-stream', async () => {
    let sent = false
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (!sent) {
          sent = true
          controller.enqueue(textReplyFrames()[1])
        } else {
          controller.error(new TypeError('terminated'))
        }
      },
    })
    mockFetch.mockResolvedValueOnce(new Response(body, { status: 200 }))

    const events = await collect(provider.chat(hello))
    expect(events).toEqual([{ type: 'text', content: 'Hello' }, API_ERROR])
    expect(mockTrack).toHaveBeenCalledWith({
      bond: 'ai-bedrock',
      operation: 'chat',
      error: { name: 'BedrockResponseInterrupted' },
    })
  })

  it('ends with the mapped error on a mid-stream exception', async () => {
    mockFetch.mockResolvedValueOnce(
      streamResponse([exceptionFrame('throttlingException', 'Too many requests')]),
    )
    const events = await collect(provider.chat(hello))
    expect(events).toEqual([
      {
        type: 'error',
        message: 'AI rate limit exceeded. Please try again shortly.',
        errorKey: 'ai.error.apiError',
      },
    ])
  })
})

describe('chat — non-streaming', () => {
  it('POSTs to /converse and yields the reply then done', async () => {
    mockFetch.mockResolvedValueOnce(
      jsonResponse(200, converseBody, { 'x-amzn-requestid': 'aws-2' }),
    )

    const events = await collect(provider.chat({ ...hello, stream: false }))

    expect(fetchCall().url).toBe(
      'https://bedrock-runtime.us-east-1.amazonaws.com/model/amazon.nova-lite-v1%3A0/converse',
    )
    expect(events).toEqual([
      { type: 'text', content: 'Hi there' },
      {
        type: 'done',
        usage: { inputTokens: 4, outputTokens: 2 },
        provider: {
          requestId: 'req-1',
          endpoint:
            'https://bedrock-runtime.us-east-1.amazonaws.com/model/amazon.nova-lite-v1%3A0/converse',
          traceId: 'aws-2',
        },
      },
    ])
  })

  it('yields an error event and reports it for a 2xx body that is not JSON', async () => {
    mockFetch.mockResolvedValueOnce(new Response('<html>captive portal</html>', { status: 200 }))
    const events = await collect(provider.chat({ ...hello, stream: false }))
    expect(events).toEqual([API_ERROR])
    expect(mockTrack).toHaveBeenCalledWith({
      bond: 'ai-bedrock',
      operation: 'chat',
      error: { name: 'BedrockResponseInterrupted' },
    })
  })
})

describe('chat — configuration errors', () => {
  it('throws the tagged config-missing error naming AWS_ACCESS_KEY_ID, without calling fetch', async () => {
    delete process.env.AWS_ACCESS_KEY_ID
    await expect(collect(provider.chat(hello))).rejects.toMatchObject({
      statusCode: 503,
      errorKey: 'config.notConfigured',
      message: expect.stringMatching(/^AWS_ACCESS_KEY_ID is not set/),
    })
    expect(mockFetch).not.toHaveBeenCalled()
    expect(mockTrack).toHaveBeenCalledWith({
      bond: 'ai-bedrock',
      operation: 'chat',
      error: { name: 'BedrockNotConfigured' },
    })
  })

  it('throws naming AWS_SECRET_ACCESS_KEY when only the secret is missing', async () => {
    delete process.env.AWS_SECRET_ACCESS_KEY
    await expect(collect(provider.chat(hello))).rejects.toThrow(/AWS_SECRET_ACCESS_KEY is not set/)
  })

  it('accepts credentials passed in config', async () => {
    delete process.env.AWS_ACCESS_KEY_ID
    delete process.env.AWS_SECRET_ACCESS_KEY
    mockFetch.mockResolvedValueOnce(streamResponse(textReplyFrames()))
    const events = await collect(
      createProvider({ accessKeyId: 'AKIACONFIG', secretAccessKey: 'secret' }).chat(hello),
    )
    expect(events.at(-1)?.type).toBe('done')
    expect(fetchCall().headers.authorization).toContain('Credential=AKIACONFIG/')
  })

  it('throws for an invalid region name', async () => {
    process.env.AWS_REGION = 'not a region'
    await expect(collect(provider.chat(hello))).rejects.toThrow(/is not an AWS region name/)
    expect(mockFetch).not.toHaveBeenCalled()
  })
})

describe('chat — HTTP failures', () => {
  it.each([
    [
      400,
      'ValidationException',
      'Malformed input request',
      'AI request was invalid — check the model and request parameters.',
    ],
    [
      400,
      'ValidationException',
      'Input is too long for requested model.',
      "Conversation too long for the model's context window.",
    ],
    [
      403,
      'AccessDeniedException',
      "You don't have access to the model",
      'AI service configuration error.',
    ],
    [
      403,
      'UnrecognizedClientException',
      'The security token included in the request is invalid.',
      'AI service configuration error.',
    ],
    [
      404,
      'ResourceNotFoundException',
      'Model not found',
      'AI request was invalid — check the model and request parameters.',
    ],
    [
      400,
      'ServiceQuotaExceededException',
      'Too many tokens per day',
      'AI rate limit exceeded. Please try again shortly.',
    ],
    [424, 'ModelErrorException', 'The model failed', 'AI service error. Please try again.'],
    [500, 'InternalServerException', 'Internal error', 'AI service error. Please try again.'],
    [
      502,
      undefined,
      'Bad gateway',
      'AI service is temporarily overloaded. Please try again in a moment.',
    ],
  ])(
    'maps HTTP %i (%s) to a safe error event and reports it',
    async (status, code, detail, message) => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse(
          status,
          { message: detail },
          code ? { 'x-amzn-errortype': `${code}:http://internal.amazon.com/coral/` } : {},
        ),
      )
      const onProviderHttpError = vi.fn()

      const events = await collect(provider.chat({ ...hello, onProviderHttpError }))

      expect(events).toEqual([{ type: 'error', message, errorKey: 'ai.error.apiError' }])
      expect(JSON.stringify(events)).not.toContain(detail)
      expect(onProviderHttpError).toHaveBeenCalledWith(status, detail)
      expect(mockFetch).toHaveBeenCalledTimes(1)
      expect(mockTrack).toHaveBeenCalledWith({
        bond: 'ai-bedrock',
        operation: 'chat',
        error: { name: `BedrockHttp${status}` },
        ...(code ? { detail: code } : {}),
      })
    },
  )

  it('survives an onProviderHttpError callback that throws', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse(400, { message: 'bad' }))
    const events = await collect(
      provider.chat({
        ...hello,
        onProviderHttpError: () => {
          throw new Error('host bug')
        },
      }),
    )
    expect(events).toEqual([
      {
        type: 'error',
        message: 'AI request was invalid — check the model and request parameters.',
        errorKey: 'ai.error.apiError',
      },
    ])
  })

  it('yields an error event and reports a network failure', async () => {
    mockFetch.mockRejectedValueOnce(new TypeError('fetch failed'))
    const events = await collect(provider.chat(hello))
    expect(events).toEqual([API_ERROR])
    expect(mockTrack).toHaveBeenCalledWith({
      bond: 'ai-bedrock',
      operation: 'chat',
      error: { name: 'BedrockNetworkError' },
    })
  })

  it("rethrows the caller's own abort and does not report it", async () => {
    const controller = new AbortController()
    mockFetch.mockImplementationOnce(async () => {
      controller.abort(new DOMException('client left', 'AbortError'))
      throw new DOMException('client left', 'AbortError')
    })
    await expect(collect(provider.chat({ ...hello, signal: controller.signal }))).rejects.toThrow(
      'client left',
    )
    expect(mockTrack).not.toHaveBeenCalled()
    expect(mockFetch.mock.calls[0][1]?.signal).toBe(controller.signal)
  })
})

describe('chat — throttling and retries', () => {
  beforeEach(() => {
    vi.spyOn(Math, 'random').mockReturnValue(0)
  })

  it('retries a 429 and a 503, re-signing each attempt, then succeeds', async () => {
    mockFetch
      .mockResolvedValueOnce(
        jsonResponse(
          429,
          { message: 'Too many requests' },
          { 'x-amzn-errortype': 'ThrottlingException', 'retry-after': '0' },
        ),
      )
      .mockResolvedValueOnce(
        jsonResponse(
          503,
          { message: 'Unavailable' },
          { 'x-amzn-errortype': 'ServiceUnavailableException', 'retry-after': '0' },
        ),
      )
      .mockResolvedValueOnce(streamResponse(textReplyFrames()))
    const onRateLimit = vi.fn<(event: AiRateLimitEvent) => void>()
    const onProviderWait = vi.fn<(event: AiRateLimitEvent) => void>()

    const events = await collect(createProvider({ onRateLimit }).chat({ ...hello, onProviderWait }))

    expect(events.at(-1)?.type).toBe('done')
    expect(mockFetch).toHaveBeenCalledTimes(3)
    expect(onRateLimit.mock.calls.map(([event]) => event)).toEqual([
      {
        provider: 'bedrock',
        model: BEDROCK_DEFAULT_MODEL,
        status: 429,
        attempt: 1,
        willRetry: true,
        retryInMs: 0,
        retryAfterSeconds: 0,
        upstreamError: { type: 'ThrottlingException', message: 'Too many requests' },
      },
      {
        provider: 'bedrock',
        model: BEDROCK_DEFAULT_MODEL,
        status: 503,
        attempt: 2,
        willRetry: true,
        retryInMs: 0,
        retryAfterSeconds: 0,
        upstreamError: { type: 'ServiceUnavailableException', message: 'Unavailable' },
      },
    ])
    expect(onProviderWait).toHaveBeenCalledTimes(2)
    for (const call of [0, 1, 2]) {
      expect(fetchCall(call).headers.authorization).toMatch(/Signature=[0-9a-f]{64}$/)
    }
  })

  it('gives up after 3 retries with the rate-limit error', async () => {
    mockFetch.mockImplementation(async () =>
      jsonResponse(
        429,
        { message: 'slow down' },
        { 'x-amzn-errortype': 'ThrottlingException', 'retry-after': '0' },
      ),
    )
    const onRateLimit = vi.fn<(event: AiRateLimitEvent) => void>()
    const onProviderWait = vi.fn<(event: AiRateLimitEvent) => void>()

    const events = await collect(createProvider({ onRateLimit }).chat({ ...hello, onProviderWait }))

    expect(events).toEqual([
      {
        type: 'error',
        message: 'AI rate limit exceeded. Please try again shortly.',
        errorKey: 'ai.error.apiError',
      },
    ])
    expect(mockFetch).toHaveBeenCalledTimes(4)
    expect(onRateLimit.mock.calls.map(([event]) => event.willRetry)).toEqual([
      true,
      true,
      true,
      false,
    ])
    expect(onProviderWait).toHaveBeenCalledTimes(3)
  })

  it('fails at once when retry-after is longer than a minute', async () => {
    mockFetch.mockResolvedValueOnce(
      jsonResponse(
        429,
        { message: 'daily quota' },
        { 'x-amzn-errortype': 'ThrottlingException', 'retry-after': '3600' },
      ),
    )
    const events = await collect(provider.chat(hello))
    expect(mockFetch).toHaveBeenCalledTimes(1)
    expect(events[0]).toMatchObject({
      type: 'error',
      message: 'AI rate limit exceeded. Please try again shortly.',
    })
  })

  it('survives an onRateLimit callback that throws', async () => {
    mockFetch
      .mockResolvedValueOnce(jsonResponse(429, {}, { 'retry-after': '0' }))
      .mockResolvedValueOnce(streamResponse(textReplyFrames()))
    const events = await collect(
      createProvider({
        onRateLimit: () => {
          throw new Error('host bug')
        },
      }).chat(hello),
    )
    expect(events.at(-1)?.type).toBe('done')
  })

  it("rethrows the caller's abort during a retry wait", async () => {
    const controller = new AbortController()
    mockFetch.mockResolvedValueOnce(jsonResponse(503, {}))
    const pending = collect(
      provider.chat({
        ...hello,
        signal: controller.signal,
        onProviderWait: () => controller.abort(new Error('cancelled by user')),
      }),
    )
    await expect(pending).rejects.toThrow('cancelled by user')
    expect(mockFetch).toHaveBeenCalledTimes(1)
  })

  it('does not retry other client errors', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse(400, { message: 'bad' }))
    await collect(provider.chat(hello))
    expect(mockFetch).toHaveBeenCalledTimes(1)
  })
})
