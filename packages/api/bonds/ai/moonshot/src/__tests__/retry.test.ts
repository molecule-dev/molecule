import { getEventListeners } from 'node:events'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { ChatEvent, ChatParams } from '@molecule/api-ai'

import { createProvider } from '../provider.js'

function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  })
}

async function collect(provider: ReturnType<typeof createProvider>, params: ChatParams) {
  const events: ChatEvent[] = []
  for await (const event of provider.chat(params)) events.push(event)
  return events
}

const overloaded = () => jsonResponse(503, { error: { message: 'Kimi is overloaded' } })
const quotaExhausted = () =>
  jsonResponse(429, {
    error: {
      message:
        'Your account is suspended due to insufficient balance, please recharge your account',
      type: 'exceeded_current_quota_error',
    },
  })
const toolSuccess = () =>
  jsonResponse(200, {
    choices: [
      {
        message: {
          content: null,
          tool_calls: [
            {
              id: 'pending-call',
              type: 'function',
              function: { name: 'read_file', arguments: '{"path":"src/provider.ts"}' },
            },
          ],
        },
      },
    ],
    usage: { prompt_tokens: 20, completion_tokens: 4 },
  })

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn())
  vi.spyOn(Math, 'random').mockReturnValue(0)
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('configurable same-request overload retries', () => {
  it('until-aborted survives five overloads and replays the exact history, tools and request id', async () => {
    vi.useFakeTimers()
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockImplementation(() =>
      Promise.resolve(fetch.mock.calls.length <= 5 ? overloaded() : toolSuccess()),
    )
    const controller = new AbortController()
    const rateLimits: unknown[] = []
    const provider = createProvider({
      apiKey: 'test-key',
      rateLimitRetries: 'until-aborted',
      onRateLimit: (event) => rateLimits.push(event),
    })
    const messages: ChatParams['messages'] = [
      { role: 'user', content: 'Inspect this source.' },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'I will read it.' },
          { type: 'tool_use', id: 'completed-call', name: 'list_files', input: { path: '.' } },
        ],
        reasoning: 'preserve-this-reasoning',
      },
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'completed-call', content: 'src/provider.ts' },
        ],
      },
    ]
    const originalMessages = structuredClone(messages)
    const params: ChatParams = {
      messages,
      tools: [
        {
          name: 'read_file',
          description: 'Read source',
          parameters: { type: 'object', properties: { path: { type: 'string' } } },
          execute: async (input) => input, // stub: fetch is mocked, never invoked
        },
      ],
      cacheControl: { type: 'ephemeral' },
      requestId: 'same-request-across-overloads',
      signal: controller.signal,
      stream: false,
    }

    const result = collect(provider, params)
    await vi.runAllTimersAsync()
    const events = await result

    expect(fetch).toHaveBeenCalledTimes(6)
    expect(rateLimits).toHaveLength(5)
    const requests = fetch.mock.calls.map(([, init]) => init as RequestInit)
    expect(new Set(requests.map((request) => request.body)).size).toBe(1)
    expect(
      new Set(
        requests.map((request) => (request.headers as Record<string, string>)['X-Mol-Request-Id']),
      ),
    ).toEqual(new Set(['same-request-across-overloads']))
    const wire = JSON.parse(requests[0].body as string)
    expect(wire.messages).toHaveLength(3)
    expect(wire.messages[1].tool_calls[0].id).toBe('completed-call')
    expect(wire.messages[1].reasoning_content).toBe('preserve-this-reasoning')
    expect(wire.messages[2].tool_call_id).toBe('completed-call')
    expect(wire.tools[0].function.name).toBe('read_file')
    expect(messages).toEqual(originalMessages)
    expect(events).toContainEqual({
      type: 'tool_use',
      id: 'pending-call',
      name: 'read_file',
      input: { path: 'src/provider.ts' },
    })
    expect(events.at(-1)).toEqual({
      type: 'done',
      usage: { inputTokens: 20, outputTokens: 4 },
    })
  })

  it('keeps the historical default of three retries (four posts) before failing', async () => {
    vi.useFakeTimers()
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockImplementation(() => Promise.resolve(overloaded()))
    const result = collect(createProvider({ apiKey: 'test-key' }), {
      messages: [{ role: 'user', content: 'hello' }],
      stream: false,
    })
    await vi.runAllTimersAsync()
    const events = await result
    expect(fetch).toHaveBeenCalledTimes(4)
    expect(events.at(-1)).toMatchObject({ type: 'error', message: /overloaded/ })
  })

  it('fails an exhausted balance at once under a bounded budget and reports why', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockImplementation(() => Promise.resolve(quotaExhausted()))
    const rateLimits: unknown[] = []
    const events = await collect(
      createProvider({ apiKey: 'test-key', onRateLimit: (event) => rateLimits.push(event) }),
      { messages: [{ role: 'user', content: 'hello' }], stream: false },
    )
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(rateLimits).toEqual([
      expect.objectContaining({
        status: 429,
        willRetry: false,
        upstreamError: {
          type: 'exceeded_current_quota_error',
          message: expect.stringMatching(/insufficient balance/),
        },
      }),
    ])
    expect(events.at(-1)).toMatchObject({ type: 'error', message: /unavailable right now/ })
  })

  it('keeps the same request pending through an exhausted balance under until-aborted', async () => {
    vi.useFakeTimers()
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockImplementation(() =>
      Promise.resolve(fetch.mock.calls.length <= 3 ? quotaExhausted() : toolSuccess()),
    )
    const rateLimits: { upstreamError?: { type?: string }; willRetry: boolean }[] = []
    const result = collect(
      createProvider({
        apiKey: 'test-key',
        rateLimitRetries: 'until-aborted',
        onRateLimit: (event) => rateLimits.push(event),
      }),
      {
        messages: [{ role: 'user', content: 'hello' }],
        signal: new AbortController().signal,
        stream: false,
      },
    )
    await vi.runAllTimersAsync()
    const events = await result
    expect(fetch).toHaveBeenCalledTimes(4)
    expect(new Set(fetch.mock.calls.map(([, init]) => (init as RequestInit).body)).size).toBe(1)
    expect(rateLimits).toHaveLength(3)
    expect(
      rateLimits.every(
        (e) => e.willRetry && e.upstreamError?.type === 'exceeded_current_quota_error',
      ),
    ).toBe(true)
    expect(events.some((e) => e.type === 'tool_use')).toBe(true)
  })

  it('still retries an ordinary 429 rate limit with its reason attached', async () => {
    vi.useFakeTimers()
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockImplementation(() =>
      Promise.resolve(
        jsonResponse(429, {
          error: { type: 'rate_limit_reached_error', message: 'max RPM reached' },
        }),
      ),
    )
    const rateLimits: { upstreamError?: unknown }[] = []
    const result = collect(
      createProvider({ apiKey: 'test-key', onRateLimit: (event) => rateLimits.push(event) }),
      { messages: [{ role: 'user', content: 'hello' }], stream: false },
    )
    await vi.runAllTimersAsync()
    const events = await result
    expect(fetch).toHaveBeenCalledTimes(4)
    expect(rateLimits[0]).toMatchObject({
      upstreamError: { type: 'rate_limit_reached_error', message: 'max RPM reached' },
    })
    expect(events.at(-1)).toMatchObject({ type: 'error', message: /rate limit exceeded/ })
  })

  it('keeps retrying under until-aborted when a rejected body cannot be read', async () => {
    vi.useFakeTimers()
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    const unreadable = (status: number) =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.error(new Error('connection reset'))
          },
        }),
        { status },
      )
    fetch.mockImplementation(() =>
      Promise.resolve(
        fetch.mock.calls.length === 1
          ? unreadable(429)
          : fetch.mock.calls.length === 2
            ? unreadable(503)
            : toolSuccess(),
      ),
    )
    const rateLimits: unknown[] = []
    const result = collect(
      createProvider({
        apiKey: 'test-key',
        rateLimitRetries: 'until-aborted',
        onRateLimit: (event) => rateLimits.push(event),
      }),
      {
        messages: [{ role: 'user', content: 'hello' }],
        signal: new AbortController().signal,
        stream: false,
      },
    )
    await vi.runAllTimersAsync()
    const events = await result
    expect(fetch).toHaveBeenCalledTimes(3)
    expect(rateLimits).toEqual([
      expect.not.objectContaining({ upstreamError: expect.anything() }),
      expect.not.objectContaining({ upstreamError: expect.anything() }),
    ])
    expect(events.some((e) => e.type === 'tool_use')).toBe(true)
  })

  it('still ends the request when the caller aborts while a rejected body is read', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    const controller = new AbortController()
    fetch.mockImplementation(() =>
      Promise.resolve(
        new Response(
          new ReadableStream({
            start(stream) {
              controller.abort(new Error('caller stopped'))
              stream.error(new Error('aborted read'))
            },
          }),
          { status: 429 },
        ),
      ),
    )
    await expect(
      collect(createProvider({ apiKey: 'test-key', rateLimitRetries: 'until-aborted' }), {
        messages: [{ role: 'user', content: 'hello' }],
        signal: controller.signal,
        stream: false,
      }),
    ).rejects.toThrow('caller stopped')
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it.each([401, 400])(
    'does not retry permanent HTTP %i failures in until-aborted mode',
    async (status) => {
      const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
      fetch.mockResolvedValue(jsonResponse(status, { error: { message: 'invalid request' } }))
      const events = await collect(
        createProvider({ apiKey: 'test-key', rateLimitRetries: 'until-aborted' }),
        {
          messages: [{ role: 'user', content: 'hello' }],
          signal: new AbortController().signal,
          stream: false,
        },
      )
      expect(fetch).toHaveBeenCalledTimes(1)
      expect(events.at(-1)?.type).toBe('error')
    },
  )

  it('requires caller cancellation before until-aborted can make a request', async () => {
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    await expect(
      collect(createProvider({ apiKey: 'test-key', rateLimitRetries: 'until-aborted' }), {
        messages: [{ role: 'user', content: 'hello' }],
      }),
    ).rejects.toThrow(/until-aborted.*signal/i)
    expect(fetch).not.toHaveBeenCalled()
  })

  it.each([-1, 1.5, Number.POSITIVE_INFINITY, Number.NaN])(
    'rejects invalid bounded retry count %s',
    (rateLimitRetries) => {
      expect(() => createProvider({ apiKey: 'test-key', rateLimitRetries })).toThrow(
        /rateLimitRetries/,
      )
    },
  )

  it('cancels backoff promptly, removes its listener and never posts again', async () => {
    vi.useFakeTimers()
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(overloaded())
    const controller = new AbortController()
    const add = vi.spyOn(controller.signal, 'addEventListener')
    const remove = vi.spyOn(controller.signal, 'removeEventListener')
    const provider = createProvider({
      apiKey: 'test-key',
      rateLimitRetries: 'until-aborted',
      onRateLimit: () => queueMicrotask(() => controller.abort(new Error('caller stopped'))),
    })
    const result = collect(provider, {
      messages: [{ role: 'user', content: 'hello' }],
      signal: controller.signal,
      stream: false,
    })
    await expect(result).rejects.toThrow('caller stopped')
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(add).toHaveBeenCalledWith('abort', expect.any(Function), { once: true })
    expect(remove).toHaveBeenCalledWith('abort', expect.any(Function))
    await vi.runAllTimersAsync()
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it("rethrows the CALLER's abort during the backoff sleep instead of the discarded 429's rate-limit message", async () => {
    // A CANCELLED request must not be answered with the discarded response's
    // rate-limit error event — the caller's abort is the caller's to see, the
    // same exception the pre-response and mid-stream phases keep.
    vi.useFakeTimers()
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockImplementation(() => Promise.resolve(overloaded()))
    const controller = new AbortController()
    const provider = createProvider({ apiKey: 'test-key' })
    const result = collect(provider, {
      messages: [{ role: 'user', content: 'hello' }],
      signal: controller.signal,
      stream: false,
    })
    const aborting = expect(result).rejects.toThrow('caller stopped')
    // Let the provider take the 429 and enter the backoff sleep, then abort
    // the way a caller that gave up would.
    await vi.advanceTimersByTimeAsync(0)
    controller.abort(new Error('caller stopped'))
    await aborting
    // One attempt: the abort ended the retry instead of issuing another fetch.
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('does not arm the backoff timer when the caller aborted before the sleep began', async () => {
    // A signal that aborted BEFORE the sleep registers its listener never fires
    // another `abort` event, so the sleep must check `signal.aborted` up front.
    // Here the abort fires synchronously inside the onRateLimit callback, so by
    // the time the sleep starts the signal is already aborted.
    vi.useFakeTimers()
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    fetch.mockResolvedValue(overloaded())
    const controller = new AbortController()
    const provider = createProvider({
      apiKey: 'test-key',
      onRateLimit: () => controller.abort(new Error('caller stopped')),
    })
    const result = collect(provider, {
      messages: [{ role: 'user', content: 'hello' }],
      signal: controller.signal,
      stream: false,
    })
    const aborting = expect(result).rejects.toThrow('caller stopped')
    await vi.advanceTimersByTimeAsync(0)
    // Nothing may be counting down for a signal that has already aborted.
    expect(vi.getTimerCount()).toBe(0)
    await aborting
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('drops the backoff abort listener once the backoff timer fires, so a reused caller signal accumulates none', async () => {
    // `{ once: true }` only removes the listener when abort FIRES. A caller that
    // passes one long-lived controller's signal across turns would otherwise
    // keep one dead listener per rate-limited retry forever. The listener must
    // be removed when the timer wins.
    vi.useFakeTimers()
    const fetch = globalThis.fetch as ReturnType<typeof vi.fn>
    let call = 0
    fetch.mockImplementation(() => {
      call += 1
      if (call === 1) return Promise.resolve(overloaded())
      return Promise.resolve(toolSuccess())
    })
    const controller = new AbortController()
    const result = collect(createProvider({ apiKey: 'test-key', rateLimitRetries: 1 }), {
      messages: [{ role: 'user', content: 'hello' }],
      signal: controller.signal,
      stream: false,
    })
    // Run out the whole backoff (the timer path, not the abort path) and let
    // the retried request finish.
    await vi.runAllTimersAsync()
    await result
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0)
  })
})
