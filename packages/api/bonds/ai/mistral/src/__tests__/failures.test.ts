/**
 * Tests for how `chat()` reports failure: a rejected request, a network
 * failure, an unreadable success body, and the 429/503 retry loop. Every
 * failure must arrive as an `error` event, with `bond.failure` telemetry that
 * carries a class name and never the vendor's message.
 *
 * @module
 */

import { getEventListeners } from 'node:events'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { AiRateLimitEvent, ChatEvent, ChatParams } from '@molecule/api-ai'
import { trackBondFailure } from '@molecule/api-analytics'

import { createProvider } from '../provider.js'
import { collect, completion, jsonResponse, snapshotEnv } from './helpers.js'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

const mockFetch = vi.fn<(input: string | URL | Request, init?: RequestInit) => Promise<Response>>()
let restoreEnv: () => void

const ASK: ChatParams = { messages: [{ role: 'user', content: 'Hello' }], stream: false }

/**
 * Builds the `error` event the bond yields for a failure.
 * @param message - The client-facing message.
 * @returns The event.
 */
const errorEvent = (message: string): ChatEvent => ({
  type: 'error',
  message,
  errorKey: 'ai.error.apiError',
})

/** The message for a failure with nothing more specific to say. */
const GENERIC = 'AI service error. Please try again.'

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
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  restoreEnv()
})

describe('chat() — rejected requests', () => {
  it('reports HTTP 402 as an exhausted provider balance without retrying', async () => {
    mockFetch.mockResolvedValue(
      jsonResponse(402, {
        object: 'error',
        message: 'You need a subscription to access this API.',
        type: 'billing_no_api_budget_configured',
        code: '2314',
      }),
    )

    const events = await collect(createProvider().chat(ASK))

    expect(events).toEqual([
      errorEvent('AI service is unavailable — provider credit balance too low.'),
    ])
    expect(mockFetch).toHaveBeenCalledTimes(1)
    expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
      bond: 'ai-mistral',
      operation: 'chat',
      error: { name: 'MistralHttp402' },
      detail: '2314',
    })
  })

  it('reports a 401 as a configuration error event, with class-only telemetry', async () => {
    mockFetch.mockResolvedValue(
      jsonResponse(401, { message: 'Unauthorized', request_id: 'abc123' }),
    )
    const onProviderHttpError = vi.fn()

    const events = await collect(createProvider().chat({ ...ASK, onProviderHttpError }))

    expect(events).toEqual([
      errorEvent('AI service configuration error (HTTP 401) — the API key was rejected.'),
    ])
    expect(mockFetch).toHaveBeenCalledTimes(1)
    expect(onProviderHttpError).toHaveBeenCalledExactlyOnceWith(401, 'Unauthorized')
    expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
      bond: 'ai-mistral',
      operation: 'chat',
      error: { name: 'MistralHttp401' },
    })
  })

  it('reports a 422 validation list by field path, never quoting the rejected input', async () => {
    mockFetch.mockResolvedValue(
      jsonResponse(422, {
        object: 'error',
        message: {
          detail: [
            {
              type: 'extra_forbidden',
              loc: ['body', 'stream_options'],
              msg: 'Extra inputs are not permitted',
              input: { include_usage: true, secret: 'the user prompt' },
            },
            { type: 'missing', loc: ['body', 'messages', 0, 'content'], msg: 'Field required' },
          ],
        },
        type: 'invalid_request_error',
        param: null,
        code: null,
      }),
    )
    const onProviderHttpError = vi.fn()

    const events = await collect(createProvider().chat({ ...ASK, onProviderHttpError }))

    expect(events).toEqual([
      errorEvent('AI request was invalid — check the model and request parameters.'),
    ])
    expect(onProviderHttpError).toHaveBeenCalledExactlyOnceWith(
      422,
      'body.stream_options: Extra inputs are not permitted; body.messages.0.content: Field required',
    )
    expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
      bond: 'ai-mistral',
      operation: 'chat',
      error: { name: 'MistralHttp422' },
      detail: 'invalid_request_error',
    })
    expect(JSON.stringify(vi.mocked(trackBondFailure).mock.calls)).not.toContain('user prompt')
  })

  it('reads a bare FastAPI validation body ({ detail: [...] })', async () => {
    mockFetch.mockResolvedValue(
      jsonResponse(422, {
        detail: [{ loc: ['body', 'model'], msg: 'Field required', type: 'missing' }],
      }),
    )
    const onProviderHttpError = vi.fn()

    await collect(createProvider().chat({ ...ASK, onProviderHttpError }))

    expect(onProviderHttpError).toHaveBeenCalledExactlyOnceWith(422, 'body.model: Field required')
  })

  it('names a context-window overflow distinctly (400 and 422)', async () => {
    const tooLong = {
      object: 'error',
      message:
        'Prompt contains 40000 tokens and 0 draft tokens, too large for model with 32768 maximum context length',
      type: 'invalid_request_error',
      param: null,
      code: '3051',
    }
    for (const status of [400, 422]) {
      mockFetch.mockResolvedValueOnce(jsonResponse(status, tooLong))
      expect(await collect(createProvider().chat(ASK))).toEqual([
        errorEvent("Conversation too long for the model's context window."),
      ])
    }
    expect(trackBondFailure).toHaveBeenCalledWith({
      bond: 'ai-mistral',
      operation: 'chat',
      error: { name: 'MistralHttp400' },
      detail: '3051',
    })
  })

  it('reports any other 400 as an invalid request', async () => {
    mockFetch.mockResolvedValue(
      jsonResponse(400, {
        object: 'error',
        message: 'Invalid model: nope',
        type: 'invalid_model',
        code: '1500',
      }),
    )
    expect(await collect(createProvider().chat(ASK))).toEqual([
      errorEvent('AI request was invalid — check the model and request parameters.'),
    ])
  })

  it('reports a 404 (retired/unknown model) as an invalid request, not a retryable service error', async () => {
    mockFetch.mockResolvedValue(
      jsonResponse(404, {
        object: 'error',
        message: 'Model not found: retired-model',
        type: 'not_found',
      }),
    )
    expect(await collect(createProvider().chat(ASK))).toEqual([
      errorEvent('AI request was invalid — check the model and request parameters.'),
    ])
  })

  it('reports a 403 as the key not being allowed', async () => {
    mockFetch.mockResolvedValue(jsonResponse(403, { message: 'Forbidden' }))
    expect(await collect(createProvider().chat(ASK))).toEqual([
      errorEvent(
        'AI service configuration error (HTTP 403) — the API key is not allowed to make this request.',
      ),
    ])
  })

  it.each([500, 502, 504, 529])('reports a %i as a temporary overload', async (status) => {
    mockFetch.mockResolvedValue(jsonResponse(status, { message: 'Service unavailable' }))
    expect(await collect(createProvider().chat(ASK))).toEqual([
      errorEvent('AI service is temporarily overloaded. Please try again in a moment.'),
    ])
    expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
      bond: 'ai-mistral',
      operation: 'chat',
      error: { name: `MistralHttp${status}` },
    })
  })

  it('names the status of a rejection it has no sentence for', async () => {
    mockFetch.mockResolvedValue(jsonResponse(418, { message: 'teapot' }))
    expect(await collect(createProvider().chat(ASK))).toEqual([
      errorEvent('AI service error (HTTP 418). Please try again.'),
    ])
  })

  it('reads an OpenAI-style error wrapper from a gateway', async () => {
    mockFetch.mockResolvedValue(
      jsonResponse(400, { error: { message: 'bad thing', type: 'gateway_error', code: 42 } }),
    )
    const onProviderHttpError = vi.fn()

    await collect(createProvider().chat({ ...ASK, onProviderHttpError }))

    expect(onProviderHttpError).toHaveBeenCalledExactlyOnceWith(400, 'bad thing')
    expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
      bond: 'ai-mistral',
      operation: 'chat',
      error: { name: 'MistralHttp400' },
      detail: '42',
    })
  })

  it('falls back to the status when the error body is not JSON', async () => {
    mockFetch.mockResolvedValue(new Response('<html>Bad Gateway</html>', { status: 502 }))
    const onProviderHttpError = vi.fn()

    const events = await collect(createProvider().chat({ ...ASK, onProviderHttpError }))

    expect(events).toEqual([
      errorEvent('AI service is temporarily overloaded. Please try again in a moment.'),
    ])
    expect(onProviderHttpError).toHaveBeenCalledExactlyOnceWith(502, 'HTTP 502')
  })

  it('still reports the rejection when its body cannot be read', async () => {
    const response = new Response(null, { status: 500 })
    vi.spyOn(response, 'text').mockRejectedValue(new TypeError('terminated'))
    mockFetch.mockResolvedValue(response)

    expect(await collect(createProvider().chat(ASK))).toEqual([
      errorEvent('AI service is temporarily overloaded. Please try again in a moment.'),
    ])
    expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
      bond: 'ai-mistral',
      operation: 'chat',
      error: { name: 'MistralHttp500' },
    })
  })

  it('does not let a throwing onProviderHttpError replace the error event', async () => {
    mockFetch.mockResolvedValue(jsonResponse(401, { message: 'Unauthorized' }))
    const onProviderHttpError = vi.fn(() => {
      throw new Error('host telemetry is down')
    })

    const events = await collect(createProvider().chat({ ...ASK, onProviderHttpError }))

    expect(onProviderHttpError).toHaveBeenCalledTimes(1)
    expect(events).toEqual([
      errorEvent('AI service configuration error (HTTP 401) — the API key was rejected.'),
    ])
  })
})

describe('chat() — network failures', () => {
  it('reports a failed fetch as an error event instead of throwing', async () => {
    mockFetch.mockRejectedValue(new TypeError('fetch failed'))

    expect(await collect(createProvider().chat(ASK))).toEqual([errorEvent(GENERIC)])
    expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
      bond: 'ai-mistral',
      operation: 'chat',
      error: { name: 'MistralNetworkError' },
    })
  })

  it('names a timeout as its own failure class', async () => {
    mockFetch.mockRejectedValue(new DOMException('The operation timed out', 'TimeoutError'))

    expect(await collect(createProvider().chat(ASK))).toEqual([errorEvent(GENERIC)])
    expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
      bond: 'ai-mistral',
      operation: 'chat',
      error: { name: 'MistralTimeout' },
    })
  })

  it("rethrows the caller's own abort, with no telemetry", async () => {
    const controller = new AbortController()
    const reason = new Error('user navigated away')
    mockFetch.mockImplementation(async () => {
      controller.abort(reason)
      throw reason
    })

    await expect(
      collect(createProvider().chat({ ...ASK, signal: controller.signal })),
    ).rejects.toBe(reason)
    expect(trackBondFailure).not.toHaveBeenCalled()
  })
})

describe('chat() — unreadable success bodies', () => {
  it('reports a 2xx body that is not JSON', async () => {
    mockFetch.mockResolvedValue(new Response('<html>Please sign in</html>', { status: 200 }))

    expect(await collect(createProvider().chat(ASK))).toEqual([errorEvent(GENERIC)])
    expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
      bond: 'ai-mistral',
      operation: 'chat',
      error: { name: 'MistralInvalidResponse' },
    })
  })

  it('reports a 2xx JSON body that is not an object', async () => {
    mockFetch.mockResolvedValue(jsonResponse(200, ['not', 'a', 'completion']))

    expect(await collect(createProvider().chat(ASK))).toEqual([errorEvent(GENERIC)])
    expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
      bond: 'ai-mistral',
      operation: 'chat',
      error: { name: 'MistralInvalidResponse' },
    })
  })

  it('reports a 2xx body with no completion in it, rather than an empty reply', async () => {
    mockFetch.mockResolvedValue(jsonResponse(200, { id: 'cmpl-x', choices: [] }))

    expect(await collect(createProvider().chat(ASK))).toEqual([errorEvent(GENERIC)])
    expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
      bond: 'ai-mistral',
      operation: 'chat',
      error: { name: 'MistralInvalidResponse' },
    })
  })

  it('ends with an error, not done, when Mistral finishes the completion with an error', async () => {
    mockFetch.mockResolvedValue(
      jsonResponse(200, completion({ content: 'partial ans' }, {}, 'error')),
    )

    expect(await collect(createProvider().chat(ASK))).toEqual([
      { type: 'text', content: 'partial ans' },
      errorEvent(GENERIC),
    ])
    expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
      bond: 'ai-mistral',
      operation: 'chat',
      error: { name: 'MistralGenerationError' },
    })
  })

  it("rethrows the caller's abort when it interrupts reading the body", async () => {
    const controller = new AbortController()
    const reason = new Error('cancelled')
    const response = new Response('{}', { status: 200 })
    vi.spyOn(response, 'json').mockImplementation(async () => {
      controller.abort(reason)
      throw reason
    })
    mockFetch.mockResolvedValue(response)

    await expect(
      collect(createProvider().chat({ ...ASK, signal: controller.signal })),
    ).rejects.toBe(reason)
    expect(trackBondFailure).not.toHaveBeenCalled()
  })
})

describe('chat() — 429/503 retries', () => {
  const rateLimited = (headers: Record<string, string> = {}): Response =>
    jsonResponse(
      429,
      { object: 'error', message: 'Rate limit exceeded', type: 'rate_limited', code: '1300' },
      headers,
    )

  beforeEach(() => {
    vi.useFakeTimers()
    // No jitter, so the backoff is exact.
    vi.spyOn(Math, 'random').mockReturnValue(0)
  })

  it('waits for Retry-After, sends the request again, and reports each wait', async () => {
    mockFetch
      .mockResolvedValueOnce(rateLimited({ 'retry-after': '2' }))
      .mockResolvedValueOnce(jsonResponse(200, completion({ content: 'made it' })))
    const onRateLimit = vi.fn<(event: AiRateLimitEvent) => void>()
    const onProviderWait = vi.fn<(event: AiRateLimitEvent) => void>()

    const pending = collect(createProvider({ onRateLimit }).chat({ ...ASK, onProviderWait }))
    await vi.advanceTimersByTimeAsync(1999)
    expect(mockFetch).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    const events = await pending

    expect(mockFetch).toHaveBeenCalledTimes(2)
    expect(events.map((event) => event.type)).toEqual(['text', 'done'])
    const expected: AiRateLimitEvent = {
      provider: 'mistral',
      model: 'mistral-large-4',
      status: 429,
      attempt: 1,
      willRetry: true,
      retryInMs: 2000,
      retryAfterSeconds: 2,
      upstreamError: { type: 'rate_limited', message: 'Rate limit exceeded' },
    }
    expect(onRateLimit).toHaveBeenCalledExactlyOnceWith(expected)
    expect(onProviderWait).toHaveBeenCalledExactlyOnceWith(expected)
    // A retry that succeeds is not a failure.
    expect(trackBondFailure).not.toHaveBeenCalled()
  })

  it('reads Retry-After given as an HTTP date', async () => {
    vi.setSystemTime(new Date('2026-12-17T12:00:00Z'))
    mockFetch
      .mockResolvedValueOnce(rateLimited({ 'retry-after': 'Thu, 17 Dec 2026 12:00:05 GMT' }))
      .mockResolvedValueOnce(jsonResponse(200, completion({ content: 'ok' })))
    const onRateLimit = vi.fn<(event: AiRateLimitEvent) => void>()

    const pending = collect(createProvider({ onRateLimit }).chat(ASK))
    await vi.advanceTimersByTimeAsync(5000)
    await pending

    expect(onRateLimit).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ retryAfterSeconds: 5, retryInMs: 5000 }),
    )
  })

  it('caps a long Retry-After at 60 seconds', async () => {
    mockFetch
      .mockResolvedValueOnce(rateLimited({ 'retry-after': '3600' }))
      .mockResolvedValueOnce(jsonResponse(200, completion({ content: 'ok' })))
    const onRateLimit = vi.fn<(event: AiRateLimitEvent) => void>()

    const pending = collect(createProvider({ onRateLimit }).chat(ASK))
    await vi.advanceTimersByTimeAsync(60_000)
    await pending

    expect(onRateLimit).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ retryAfterSeconds: 3600, retryInMs: 60_000 }),
    )
  })

  it('backs off exponentially without Retry-After, then gives up after 3 retries', async () => {
    mockFetch.mockImplementation(async () => rateLimited())
    const onRateLimit = vi.fn<(event: AiRateLimitEvent) => void>()
    const onProviderWait = vi.fn<(event: AiRateLimitEvent) => void>()

    const pending = collect(createProvider({ onRateLimit }).chat({ ...ASK, onProviderWait }))
    await vi.advanceTimersByTimeAsync(1000 + 2000 + 4000)
    const events = await pending

    expect(mockFetch).toHaveBeenCalledTimes(4)
    expect(events).toEqual([errorEvent('AI rate limit exceeded. Please try again shortly.')])
    expect(
      onRateLimit.mock.calls.map(([event]) => [event.attempt, event.willRetry, event.retryInMs]),
    ).toEqual([
      [1, true, 1000],
      [2, true, 2000],
      [3, true, 4000],
      [4, false, 0],
    ])
    expect(onRateLimit.mock.calls[0][0]).not.toHaveProperty('retryAfterSeconds')
    // Only the waits are reported to the call's own hook, not the final refusal.
    expect(onProviderWait).toHaveBeenCalledTimes(3)
    expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
      bond: 'ai-mistral',
      operation: 'chat',
      error: { name: 'MistralHttp429' },
      detail: '1300',
    })
  })

  it('retries a 503 and reports it as an overload when it never recovers', async () => {
    mockFetch.mockImplementation(async () =>
      jsonResponse(503, { message: 'Service tier capacity exceeded for this model.' }),
    )

    const pending = collect(createProvider().chat(ASK))
    await vi.advanceTimersByTimeAsync(7000)
    const events = await pending

    expect(mockFetch).toHaveBeenCalledTimes(4)
    expect(events).toEqual([
      errorEvent('AI service is temporarily overloaded. Please try again in a moment.'),
    ])
  })

  it('omits upstreamError when the rejection carries no readable body', async () => {
    mockFetch
      .mockResolvedValueOnce(new Response('', { status: 429 }))
      .mockResolvedValueOnce(jsonResponse(200, completion({ content: 'ok' })))
    const onRateLimit = vi.fn<(event: AiRateLimitEvent) => void>()

    const pending = collect(createProvider({ onRateLimit }).chat(ASK))
    await vi.advanceTimersByTimeAsync(1000)
    await pending

    expect(onRateLimit.mock.calls[0][0]).not.toHaveProperty('upstreamError')
  })

  it('keeps going when the rate-limit callbacks throw', async () => {
    mockFetch
      .mockResolvedValueOnce(rateLimited({ 'retry-after': '1' }))
      .mockResolvedValueOnce(jsonResponse(200, completion({ content: 'ok' })))
    const boom = (): never => {
      throw new Error('host callback failed')
    }

    const pending = collect(
      createProvider({ onRateLimit: boom }).chat({ ...ASK, onProviderWait: boom }),
    )
    await vi.advanceTimersByTimeAsync(1000)

    expect((await pending).map((event) => event.type)).toEqual(['text', 'done'])
  })

  it("ends the wait at once on the caller's abort and rethrows its reason", async () => {
    mockFetch.mockImplementation(async () => rateLimited({ 'retry-after': '30' }))
    const controller = new AbortController()
    const reason = new Error('stop')

    const pending = collect(createProvider().chat({ ...ASK, signal: controller.signal }))
    const settled = expect(pending).rejects.toBe(reason)
    await vi.advanceTimersByTimeAsync(10)
    controller.abort(reason)
    await settled

    expect(mockFetch).toHaveBeenCalledTimes(1)
    expect(trackBondFailure).not.toHaveBeenCalled()
  })

  it('leaves no abort listener on a caller signal after a completed wait', async () => {
    mockFetch
      .mockResolvedValueOnce(rateLimited({ 'retry-after': '1' }))
      .mockResolvedValueOnce(jsonResponse(200, completion({ content: 'ok' })))
    const controller = new AbortController()

    const pending = collect(createProvider().chat({ ...ASK, signal: controller.signal }))
    await vi.advanceTimersByTimeAsync(1000)
    await pending

    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0)
  })

  it('reports the rejection when a 429 body cannot be read, and still retries', async () => {
    const unreadable = new Response(null, { status: 429 })
    vi.spyOn(unreadable, 'text').mockRejectedValue(new TypeError('terminated'))
    mockFetch
      .mockResolvedValueOnce(unreadable)
      .mockResolvedValueOnce(jsonResponse(200, completion({ content: 'ok' })))

    const pending = collect(createProvider().chat(ASK))
    await vi.advanceTimersByTimeAsync(1000)

    expect((await pending).map((event) => event.type)).toEqual(['text', 'done'])
    expect(mockFetch).toHaveBeenCalledTimes(2)
  })
})
