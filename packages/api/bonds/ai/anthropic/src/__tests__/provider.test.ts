import { getEventListeners } from 'node:events'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

const mockLogger = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
  trace: vi.fn(),
}))

vi.mock('@molecule/api-bond', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getLogger: () => mockLogger,
}))

vi.mock('@molecule/api-i18n', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  t: (key: string) => key,
}))

import type { AiRateLimitEvent } from '@molecule/api-ai'

import { createProvider } from '../provider.js'

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const mockFetch = vi.fn()

/** Collects all events from the async iterable returned by provider.chat(). */
async function collectEvents(
  iterable: AsyncIterable<{ type: string; message?: string; [k: string]: unknown }>,
): Promise<Array<{ type: string; message?: string; [k: string]: unknown }>> {
  const events: Array<{ type: string; message?: string; [k: string]: unknown }> = []
  for await (const event of iterable) {
    events.push(event)
  }
  return events
}

/**
 * Collects events while advancing fake timers to unblock retry delays.
 * Use this for tests that trigger retryable status codes (429/503/529).
 */
async function collectEventsWithRetries(
  iterable: AsyncIterable<{ type: string; message?: string; [k: string]: unknown }>,
): Promise<Array<{ type: string; message?: string; [k: string]: unknown }>> {
  const promise = collectEvents(iterable)
  // Advance far enough to exhaust all retry backoff delays (1s + 2s + 4s = 7s)
  await vi.advanceTimersByTimeAsync(60_000)
  return promise
}

/** Creates a minimal mock Response with the given status and body text. */
function mockErrorResponse(status: number, body: string): Record<string, unknown> {
  return {
    ok: false,
    status,
    statusText: `Status ${status}`,
    text: vi.fn().mockResolvedValue(body),
    json: vi.fn().mockRejectedValue(new Error('not json')),
    headers: new Headers(),
    body: null,
  }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('AnthropicAIProvider — error sanitization and timeout', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', mockFetch)
    vi.useFakeTimers()
    vi.clearAllMocks()
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  const provider = createProvider({ apiKey: 'test-key', baseUrl: 'https://test.api' })

  const minimalParams = {
    messages: [{ role: 'user' as const, content: 'Hello' }],
  }

  // =========================================================================
  // Error sanitization
  // =========================================================================

  describe('error sanitization', () => {
    it('429 response yields sanitized rate-limit message', async () => {
      mockFetch.mockResolvedValue(
        mockErrorResponse(
          429,
          JSON.stringify({ error: { message: 'Rate limit hit, retry after 30s' } }),
        ),
      )

      const events = await collectEventsWithRetries(provider.chat(minimalParams))

      expect(events).toHaveLength(1)
      expect(events[0].type).toBe('error')
      expect(events[0].message).toBe('AI rate limit exceeded. Please try again shortly.')
    })

    it('401 response yields sanitized configuration error message', async () => {
      mockFetch.mockResolvedValue(
        mockErrorResponse(
          401,
          JSON.stringify({ error: { message: 'Invalid API key: sk-ant-xxxxx' } }),
        ),
      )

      const events = await collectEvents(provider.chat(minimalParams))

      expect(events).toHaveLength(1)
      expect(events[0].type).toBe('error')
      expect(events[0].message).toBe('AI service configuration error.')
    })

    it('500 response yields generic error message', async () => {
      mockFetch.mockResolvedValue(
        mockErrorResponse(
          500,
          JSON.stringify({ error: { message: 'Internal server error in region us-east-1' } }),
        ),
      )

      const events = await collectEvents(provider.chat(minimalParams))

      expect(events).toHaveLength(1)
      expect(events[0].type).toBe('error')
      expect(events[0].message).toBe('AI service error. Please try again.')
    })

    it('a plain 400 (invalid param, not context-length) yields a distinct non-retryable message — NOT the generic "try again"', async () => {
      // Regression: every non-context-length 400 used to fall through to the
      // same generic "AI service error. Please try again." as a genuinely
      // retryable 5xx — a permanently-invalid request (bad temperature, a
      // malformed tool schema) sounds retryable, sending an executor into a
      // retry loop that can never succeed.
      mockFetch.mockResolvedValue(
        mockErrorResponse(400, JSON.stringify({ error: { message: 'max_tokens must be > 0' } })),
      )

      const events = await collectEvents(provider.chat(minimalParams))

      expect(events).toHaveLength(1)
      expect(events[0].type).toBe('error')
      expect(events[0].message).toBe(
        'AI request was invalid — check the model and request parameters.',
      )
      expect(events[0].message).not.toBe('AI service error. Please try again.')
    })

    it.each([404, 422])(
      'HTTP %i (retired/unknown model or invalid entity) yields non-retryable invalid-request message',
      async (status) => {
        mockFetch.mockResolvedValue(
          mockErrorResponse(status, JSON.stringify({ error: { message: 'model not found' } })),
        )

        const events = await collectEvents(provider.chat(minimalParams))

        expect(events).toHaveLength(1)
        expect(events[0].type).toBe('error')
        expect(events[0].message).toBe(
          'AI request was invalid — check the model and request parameters.',
        )
        expect(events[0].message).not.toBe('AI service error. Please try again.')
      },
    )

    it('a credit-balance 400 yields a billing message, not "invalid request"', async () => {
      // Regression (2026-10-10): an out-of-credit platform key returned this
      // Anthropic body on every request and the generic 400 branch reported it
      // as "AI request was invalid", misdirecting triage toward request
      // parameters that were perfectly fine.
      mockFetch.mockResolvedValue(
        mockErrorResponse(
          400,
          JSON.stringify({
            error: {
              message:
                'Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.',
            },
          }),
        ),
      )

      const events = await collectEvents(provider.chat(minimalParams))

      expect(events).toHaveLength(1)
      expect(events[0].type).toBe('error')
      expect(events[0].message).toBe('AI service is unavailable — provider credit balance too low.')
      expect(events[0].message).not.toBe(
        'AI request was invalid — check the model and request parameters.',
      )
    })

    it('raw API error body is NOT leaked to the client', async () => {
      const sensitiveBody = JSON.stringify({
        error: {
          message: 'Invalid API key: sk-ant-api03-REAL_SECRET_KEY_HERE',
          type: 'authentication_error',
        },
      })
      mockFetch.mockResolvedValue(mockErrorResponse(401, sensitiveBody))

      const events = await collectEvents(provider.chat(minimalParams))

      // The client-facing message should NOT contain the API key or raw detail
      const errorEvent = events[0]
      expect(errorEvent.message).not.toContain('sk-ant')
      expect(errorEvent.message).not.toContain('REAL_SECRET_KEY')
      expect(errorEvent.message).not.toContain('authentication_error')
      expect(errorEvent.message).toBe('AI service configuration error.')
    })

    it('non-JSON error body is NOT leaked to the client', async () => {
      mockFetch.mockResolvedValue(
        mockErrorResponse(
          503,
          '<html>Service Unavailable - internal proxy error at 10.0.0.5</html>',
        ),
      )

      const events = await collectEventsWithRetries(provider.chat(minimalParams))

      expect(events[0].message).toBe(
        'AI service is temporarily overloaded. Please try again in a moment.',
      )
      expect(events[0].message).not.toContain('10.0.0.5')
      expect(events[0].message).not.toContain('proxy')
    })

    it('all error events include errorKey for i18n', async () => {
      mockFetch.mockResolvedValue(mockErrorResponse(429, '{}'))

      const events = await collectEventsWithRetries(provider.chat(minimalParams))

      expect(events[0].errorKey).toBe('ai.error.apiError')
    })

    it('a 2xx body that is not JSON (stream:false) yields an error event, not a thrown SyntaxError', async () => {
      // Regression: the non-streaming path parsed the success body with a bare
      // json(), so a proxy/WAF interstitial on a 200 threw a raw SyntaxError
      // out of the generator — no errorKey, no sanitized message, a crash
      // instead of the error event every other failure yields.
      mockFetch.mockResolvedValue(new Response('<html>proxy interstitial</html>', { status: 200 }))

      const events = await collectEvents(provider.chat({ ...minimalParams, stream: false }))

      expect(events).toHaveLength(1)
      expect(events[0].type).toBe('error')
      expect(events[0].message).toBe('AI service error. Please try again.')
      expect(events[0].errorKey).toBe('ai.error.apiError')
    })

    it('a non-2xx error body that dies mid-read yields an error event, not a thrown TypeError', async () => {
      // The error path read the body with a bare `text()`: a connection reset
      // while the error document streams rejected there and escaped the
      // generator as a raw `TypeError: terminated` — no errorKey, so i18n and
      // the caller's error classification never fired. The status is already
      // known; an unreadable detail may only downgrade the message.
      const response = mockErrorResponse(500, '')
      ;(response.text as ReturnType<typeof vi.fn>).mockRejectedValue(new TypeError('terminated'))
      mockFetch.mockResolvedValue(response)

      const events = await collectEvents(provider.chat(minimalParams))

      expect(events).toHaveLength(1)
      expect(events[0].type).toBe('error')
      expect(events[0].errorKey).toBe('ai.error.apiError')
    })
  })

  // =========================================================================
  // Retry-After parsing (HTTP-date form must not degrade to a NaN delay)
  // =========================================================================

  describe('Retry-After header parsing', () => {
    it('an HTTP-date Retry-After (not delta-seconds) falls back to exponential backoff, not a ~0ms retry', async () => {
      // Regression: parseInt() on an HTTP-date ('Wed, 21 Oct ... GMT') yields
      // NaN. Math.min(NaN, 60000) is NaN, and setTimeout(resolve, NaN)
      // coerces to a ~0ms delay — the 429/529 backoff degraded to rapid-fire
      // retries against an already rate-limiting API.
      let call = 0
      mockFetch.mockImplementation(() => {
        call += 1
        if (call === 1) {
          return Promise.resolve({
            ok: false,
            status: 429,
            statusText: 'Too Many Requests',
            text: vi.fn().mockResolvedValue('{}'),
            json: vi.fn().mockRejectedValue(new Error('not json')),
            headers: new Headers({ 'retry-after': 'Wed, 21 Oct 2026 07:28:00 GMT' }),
            body: null,
          })
        }
        return Promise.resolve({
          ok: true,
          status: 200,
          headers: new Headers(),
          body: {
            getReader: () => ({
              read: vi.fn().mockResolvedValue({ done: true, value: undefined }),
              releaseLock: vi.fn(),
            }),
          },
        })
      })

      const eventsPromise = collectEvents(provider.chat(minimalParams))

      // If the HTTP-date parsed as NaN (pre-fix), the retry fetch would have
      // already fired well before 500ms (a NaN/negative setTimeout delay
      // coerces to ~0). The fixed code falls back to exponential backoff
      // (attempt 0 = 1000ms), so the second fetch must NOT have happened yet.
      await vi.advanceTimersByTimeAsync(500)
      expect(mockFetch).toHaveBeenCalledTimes(1)

      // Advance past the exponential-backoff delay to let the retry resolve.
      await vi.advanceTimersByTimeAsync(2_000)
      await eventsPromise

      expect(mockFetch).toHaveBeenCalledTimes(2)
    })

    it('a valid delta-seconds Retry-After is still honored', async () => {
      let call = 0
      mockFetch.mockImplementation(() => {
        call += 1
        if (call === 1) {
          return Promise.resolve({
            ok: false,
            status: 429,
            statusText: 'Too Many Requests',
            text: vi.fn().mockResolvedValue('{}'),
            json: vi.fn().mockRejectedValue(new Error('not json')),
            headers: new Headers({ 'retry-after': '2' }),
            body: null,
          })
        }
        return Promise.resolve({
          ok: true,
          status: 200,
          headers: new Headers(),
          body: {
            getReader: () => ({
              read: vi.fn().mockResolvedValue({ done: true, value: undefined }),
              releaseLock: vi.fn(),
            }),
          },
        })
      })

      const eventsPromise = collectEvents(provider.chat(minimalParams))
      // A 2-second Retry-After must still be honored (not fire early).
      await vi.advanceTimersByTimeAsync(1_000)
      expect(mockFetch).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(1_500)
      await eventsPromise
      expect(mockFetch).toHaveBeenCalledTimes(2)
    })

    it('releases the rejected response body before retrying, so the socket is not stranded', async () => {
      // Regression: the retry loop discarded each 429/529/503 response without
      // consuming or cancelling its body — and the connection pool does not
      // take a connection back until the body is consumed or cancelled, so
      // every retry under a sustained rate-limit storm held one socket for its
      // GC lifetime (the same leak the liquid-d1 bond's retry fixed). The body
      // is now READ (its text is also what tells a rate limit from an
      // overloaded/billing refusal), which consumes and so releases it.
      const text = vi
        .fn()
        .mockResolvedValue(
          JSON.stringify({ error: { type: 'rate_limit_error', message: 'slow down' } }),
        )
      let call = 0
      mockFetch.mockImplementation(() => {
        call += 1
        if (call === 1) {
          return Promise.resolve({
            ok: false,
            status: 429,
            statusText: 'Too Many Requests',
            text,
            json: vi.fn().mockRejectedValue(new Error('not json')),
            headers: new Headers(),
            body: null,
          })
        }
        return Promise.resolve({
          ok: true,
          status: 200,
          headers: new Headers(),
          body: {
            getReader: () => ({
              read: vi.fn().mockResolvedValue({ done: true, value: undefined }),
              releaseLock: vi.fn(),
            }),
          },
        })
      })

      const eventsPromise = collectEvents(provider.chat(minimalParams))
      await vi.advanceTimersByTimeAsync(60_000)
      await eventsPromise

      expect(mockFetch).toHaveBeenCalledTimes(2)
      // The 429's body was consumed BEFORE the retry fetch fired.
      expect(text).toHaveBeenCalledTimes(1)
      expect(text.mock.invocationCallOrder[0]).toBeLessThan(mockFetch.mock.invocationCallOrder[1])
    })

    it("rethrows the CALLER's abort during the backoff sleep, without reading the released body", async () => {
      // Two regressions pin this path. (1) The body-release above cancels the
      // 429's body, which makes it DISTURBED — reading it afterwards throws
      // "Body is unusable", so the abort must never fall through to the error
      // path's text() call. (2) Falling through also answered a CANCELLED
      // request with the discarded 429's message ("AI rate limit exceeded.
      // Please try again shortly."), hiding the cancel: this phase rethrows the
      // caller's abort like the pre-response and mid-stream phases do.
      const controller = new AbortController()
      // A REAL Response: its cancel() genuinely disturbs the body, so a later
      // text() really throws (a mock would silently permit the old bug).
      mockFetch.mockImplementationOnce(async () => new Response('rate limited', { status: 429 }))
      mockFetch.mockImplementation(async () => {
        throw new Error('no retry fetch may follow the abort')
      })

      const eventsPromise = collectEvents(
        provider.chat({ ...minimalParams, signal: controller.signal }),
      )
      // The assertion is attached BEFORE the abort: the rejection lands during
      // the timer advance below, and an unwatched rejection is reported as an
      // unhandled error even though the test then passes.
      const aborting = expect(eventsPromise).rejects.toThrow(/aborted/i)
      // Let the provider take the 429, release its body and enter the backoff
      // sleep, then abort the way a caller that gave up would.
      await vi.advanceTimersByTimeAsync(0)
      controller.abort()

      // The abort itself, not a rate-limit event and not a raw TypeError from
      // the disturbed body.
      await aborting
      // One attempt: the abort ended the retry instead of issuing another fetch.
      expect(mockFetch).toHaveBeenCalledTimes(1)
    })

    it("surfaces the caller's OWN abort reason, not a synthesized one", async () => {
      const controller = new AbortController()
      mockFetch.mockImplementationOnce(async () => new Response('rate limited', { status: 429 }))
      mockFetch.mockImplementation(async () => {
        throw new Error('no retry fetch may follow the abort')
      })

      const eventsPromise = collectEvents(
        provider.chat({ ...minimalParams, signal: controller.signal }),
      )
      const aborting = expect(eventsPromise).rejects.toThrow('the user pressed Stop')
      await vi.advanceTimersByTimeAsync(0)
      controller.abort(new Error('the user pressed Stop'))

      await aborting
    })

    it('drops the backoff abort listener once the backoff timer fires, so a reused caller signal accumulates none', async () => {
      // Regression: the backoff sleep registered its abort listener with `{ once:
      // true }` — which only removes the listener when abort FIRES. A caller that
      // passes one long-lived controller's signal across turns (the shape
      // `params.signal` invites) therefore kept one dead listener per
      // rate-limited retry forever, all of them firing on the controller's
      // eventual abort. The listener must be removed when the timer wins, the
      // way the liquid-d1 bond's retry sleep does.
      const controller = new AbortController()
      let call = 0
      mockFetch.mockImplementation(() => {
        call += 1
        if (call === 1) {
          return Promise.resolve({
            ok: false,
            status: 429,
            statusText: 'Too Many Requests',
            text: vi.fn().mockResolvedValue('{}'),
            json: vi.fn().mockRejectedValue(new Error('not json')),
            headers: new Headers(),
            body: null,
          })
        }
        return Promise.resolve({
          ok: true,
          status: 200,
          headers: new Headers(),
          body: {
            getReader: () => ({
              read: vi.fn().mockResolvedValue({ done: true, value: undefined }),
              releaseLock: vi.fn(),
            }),
          },
        })
      })

      const eventsPromise = collectEvents(
        provider.chat({ ...minimalParams, signal: controller.signal }),
      )
      // Run out the whole backoff (the timer path, not the abort path) and let
      // the retried request finish.
      await vi.advanceTimersByTimeAsync(60_000)
      await eventsPromise

      expect(mockFetch).toHaveBeenCalledTimes(2)
      expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0)
    })

    it('does not arm the backoff timer when the caller aborted before the sleep began', async () => {
      // A signal that aborted BEFORE the sleep registers its listener never
      // fires another `abort` event, so the sleep must check `signal.aborted`
      // up front instead of waiting for an event that cannot come. The window
      // is the `await response.text()` between the 429 arriving and the
      // sleep: here the abort fires inside that read, so by the time the
      // sleep starts the signal is already aborted — with the timer armed
      // anyway, the caller waits out the whole backoff (up to the 60 s
      // Retry-After cap) before the error event is yielded.
      const controller = new AbortController()
      mockFetch.mockImplementationOnce(async () => {
        const response = new Response('rate limited', { status: 429 })
        const text = response.text.bind(response)
        response.text = async () => {
          controller.abort()
          await text()
          return JSON.stringify({ error: { type: 'rate_limit_error' } })
        }
        return response
      })
      mockFetch.mockImplementation(async () => {
        throw new Error('no retry fetch may follow the abort')
      })

      const eventsPromise = collectEvents(
        provider.chat({ ...minimalParams, signal: controller.signal }),
      )
      // Watched before the timer advance, which is when the rejection lands
      // (an unwatched rejection is reported as an unhandled error even though
      // the test then passes).
      const aborting = expect(eventsPromise).rejects.toThrow(/aborted/i)
      // Let the provider take the 429, release its body (aborting) and reach
      // the sleep — without advancing either fake timer.
      await vi.advanceTimersByTimeAsync(0)
      // Nothing may be counting down for a signal that has already aborted.
      expect(vi.getTimerCount()).toBe(0)

      // The caller's abort, not the discarded 429's rate-limit message.
      await aborting
      expect(mockFetch).toHaveBeenCalledTimes(1)
    })

    it('invokes onRateLimit on every rate-limited response, including the exhausted one', async () => {
      mockFetch.mockResolvedValue(mockErrorResponse(429, '{}'))
      const hits: AiRateLimitEvent[] = []
      const observed = createProvider({
        apiKey: 'test-key',
        baseUrl: 'https://test.api',
        onRateLimit: (event) => hits.push(event),
      })

      const events = await collectEventsWithRetries(observed.chat(minimalParams))
      expect(events[0].type).toBe('error')

      // MAX_RETRIES = 3 → four rejected attempts, each reported.
      expect(hits).toHaveLength(4)
      expect(hits[0]).toMatchObject({
        provider: 'anthropic',
        status: 429,
        attempt: 1,
        willRetry: true,
      })
      expect(hits[0].model.length).toBeGreaterThan(0)
      // Exponential base for attempt 0 is 1000ms plus additive jitter < 500ms.
      expect(hits[0].retryInMs).toBeGreaterThanOrEqual(1_000)
      expect(hits[0].retryInMs).toBeLessThan(1_500)
      // The final attempt is exhausted: no retry, no delay.
      expect(hits[3]).toMatchObject({ attempt: 4, willRetry: false, retryInMs: 0 })
    })

    it('reports the upstream reason on an ordinary 429 that is still retried', async () => {
      mockFetch.mockResolvedValue(
        mockErrorResponse(
          429,
          JSON.stringify({
            error: { type: 'rate_limit_error', message: 'Number of requests too high' },
          }),
        ),
      )
      const hits: AiRateLimitEvent[] = []
      const observed = createProvider({
        apiKey: 'test-key',
        baseUrl: 'https://test.api',
        onRateLimit: (event) => hits.push(event),
      })

      const events = await collectEventsWithRetries(observed.chat(minimalParams))
      expect(events[0].type).toBe('error')

      // MAX_RETRIES = 3 → four rejected attempts, each reporting the reason.
      expect(mockFetch).toHaveBeenCalledTimes(4)
      expect(hits).toHaveLength(4)
      expect(hits[0]).toMatchObject({
        status: 429,
        willRetry: true,
        upstreamError: { type: 'rate_limit_error', message: 'Number of requests too high' },
      })
    })

    it('reads each rejected 429 body exactly once — a final 429 still yields the error event, not a "body already used" throw', async () => {
      // One single-use body per attempt: the FIRST text() consumes it, any
      // later text() on the same object rejects — the shape a real undici
      // body has. Each attempt's read is recorded so the test can prove the
      // loop consumed every rejected body (an unread one pins its connection)
      // and that the error path never asked for it a second time.
      const reads: Array<ReturnType<typeof vi.fn>> = []
      mockFetch.mockImplementation(() => {
        const text = vi.fn().mockImplementation(() => {
          if (text.mock.calls.length > 1) {
            return Promise.reject(new TypeError('Body is unusable'))
          }
          return Promise.resolve(
            JSON.stringify({ error: { type: 'rate_limit_error', message: 'too high' } }),
          )
        })
        reads.push(text)
        return Promise.resolve({
          ok: false,
          status: 429,
          statusText: 'Too Many Requests',
          text,
          json: vi.fn().mockRejectedValue(new Error('not json')),
          headers: new Headers(),
          body: null,
        })
      })

      const events = await collectEventsWithRetries(provider.chat(minimalParams))

      expect(mockFetch).toHaveBeenCalledTimes(4)
      // Every rejected response's body was read exactly once — consumed by the
      // retry loop, never re-read by the error path, never left unread.
      expect(reads).toHaveLength(4)
      for (const text of reads) expect(text).toHaveBeenCalledTimes(1)
      expect(events).toHaveLength(1)
      expect(events[0]).toMatchObject({
        type: 'error',
        message: 'AI rate limit exceeded. Please try again shortly.',
      })
    })

    it.each([true, false])(
      'reads a rejected body only once and reports the deadline cause when stream=%s',
      async (stream) => {
        const deadline = new AbortController()
        const timeoutSpy = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal)
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('{"error":'))
            deadline.signal.addEventListener(
              'abort',
              () => controller.error(deadline.signal.reason),
              {
                once: true,
              },
            )
          },
        })
        const response = new Response(body, { status: 429 })
        const nativeText = response.text.bind(response)
        let notifyRead!: () => void
        const readStarted = new Promise<void>((resolve) => {
          notifyRead = resolve
        })
        const text = vi.spyOn(response, 'text').mockImplementation(() => {
          notifyRead()
          return nativeText()
        })
        mockFetch.mockResolvedValue(response)

        try {
          const eventsPromise = collectEvents(provider.chat({ ...minimalParams, stream }))
          await readStarted
          deadline.abort(new DOMException('deadline-review-marker', 'TimeoutError'))
          const events = await eventsPromise

          expect(mockFetch).toHaveBeenCalledTimes(1)
          expect(text).toHaveBeenCalledTimes(1)
          expect(events).toEqual([
            expect.objectContaining({
              type: 'error',
              message: 'AI rate limit exceeded. Please try again shortly.',
            }),
          ])
          expect(mockLogger.error).toHaveBeenCalledWith('Anthropic API error', {
            status: 429,
            detail: expect.stringMatching(/HTTP 429.*TimeoutError.*deadline-review-marker/),
          })
        } finally {
          timeoutSpy.mockRestore()
        }
      },
    )

    it('keeps a completed rejected body reason in terminal server diagnostics', async () => {
      mockFetch.mockImplementation(() =>
        Promise.resolve(
          mockErrorResponse(
            429,
            JSON.stringify({ error: { message: 'completed-body-review-marker' } }),
          ),
        ),
      )

      await collectEventsWithRetries(provider.chat({ ...minimalParams, stream: false }))

      expect(mockLogger.error).toHaveBeenCalledWith('Anthropic API error', {
        status: 429,
        detail: 'completed-body-review-marker',
      })
    })

    it('a throwing onRateLimit callback does not break the request or the retry loop', async () => {
      let call = 0
      mockFetch.mockImplementation(() => {
        call += 1
        if (call === 1) return Promise.resolve(mockErrorResponse(429, '{}'))
        return Promise.resolve({
          ok: true,
          status: 200,
          headers: new Headers(),
          body: {
            getReader: () => ({
              read: vi.fn().mockResolvedValue({ done: true, value: undefined }),
              releaseLock: vi.fn(),
            }),
          },
        })
      })
      const observed = createProvider({
        apiKey: 'test-key',
        baseUrl: 'https://test.api',
        onRateLimit: () => {
          throw new Error('telemetry sink down')
        },
      })

      const events = await collectEventsWithRetries(observed.chat(minimalParams))
      // The retry still happened and the request completed without an error event.
      expect(mockFetch).toHaveBeenCalledTimes(2)
      expect(events.some((e) => e.type === 'error')).toBe(false)
    })
  })

  // =========================================================================
  // Server tools (e.g. web_search)
  // =========================================================================

  describe('server tools', () => {
    it('includes serverTools in the request body alongside custom tools', async () => {
      mockFetch.mockResolvedValue({
        ok: true,
        status: 200,
        headers: new Headers(),
        body: {
          getReader: () => ({
            read: vi.fn().mockResolvedValue({ done: true, value: undefined }),
            releaseLock: vi.fn(),
          }),
        },
      })

      const customTool = {
        name: 'read_file',
        description: 'Read a file',
        parameters: {
          type: 'object',
          properties: { path: { type: 'string' } },
          required: ['path'],
        },
        execute: vi.fn(),
      }

      await collectEvents(
        provider.chat({
          ...minimalParams,
          tools: [customTool],
          serverTools: [{ type: 'web_search_20250305', name: 'web_search' }],
        }),
      )

      expect(mockFetch).toHaveBeenCalledTimes(1)
      const body = JSON.parse((mockFetch.mock.calls[0] as [string, RequestInit])[1].body as string)
      // Should have both custom + server tools
      expect(body.tools).toHaveLength(2)
      // Custom tool has input_schema
      expect(body.tools[0].name).toBe('read_file')
      expect(body.tools[0].input_schema).toBeDefined()
      // Server tool has type, no input_schema
      expect(body.tools[1].type).toBe('web_search_20250305')
      expect(body.tools[1].name).toBe('web_search')
      expect(body.tools[1].input_schema).toBeUndefined()
    })

    it('includes multiple server tools (code_execution + web_search + web_fetch) in request body', async () => {
      mockFetch.mockResolvedValue({
        ok: true,
        status: 200,
        headers: new Headers(),
        body: {
          getReader: () => ({
            read: vi.fn().mockResolvedValue({ done: true, value: undefined }),
            releaseLock: vi.fn(),
          }),
        },
      })

      const customTool = {
        name: 'read_file',
        description: 'Read a file',
        parameters: {
          type: 'object',
          properties: { path: { type: 'string' } },
          required: ['path'],
        },
        execute: vi.fn(),
      }

      await collectEvents(
        provider.chat({
          ...minimalParams,
          tools: [customTool],
          serverTools: [
            { type: 'code_execution_20250825', name: 'code_execution' },
            { type: 'web_search_20260209', name: 'web_search' },
            { type: 'web_fetch_20260209', name: 'web_fetch' },
          ],
        }),
      )

      expect(mockFetch).toHaveBeenCalledTimes(1)
      const body = JSON.parse((mockFetch.mock.calls[0] as [string, RequestInit])[1].body as string)
      // Should have 1 custom + 3 server tools
      expect(body.tools).toHaveLength(4)
      expect(body.tools[0].name).toBe('read_file')
      expect(body.tools[0].input_schema).toBeDefined()
      expect(body.tools[1].type).toBe('code_execution_20250825')
      expect(body.tools[1].name).toBe('code_execution')
      expect(body.tools[1].input_schema).toBeUndefined()
      expect(body.tools[2].type).toBe('web_search_20260209')
      expect(body.tools[2].name).toBe('web_search')
      expect(body.tools[3].type).toBe('web_fetch_20260209')
      expect(body.tools[3].name).toBe('web_fetch')
    })

    it('sends only server tools when no custom tools provided', async () => {
      mockFetch.mockResolvedValue({
        ok: true,
        status: 200,
        headers: new Headers(),
        body: {
          getReader: () => ({
            read: vi.fn().mockResolvedValue({ done: true, value: undefined }),
            releaseLock: vi.fn(),
          }),
        },
      })

      await collectEvents(
        provider.chat({
          ...minimalParams,
          serverTools: [{ type: 'web_search_20250305', name: 'web_search' }],
        }),
      )

      const body = JSON.parse((mockFetch.mock.calls[0] as [string, RequestInit])[1].body as string)
      expect(body.tools).toHaveLength(1)
      expect(body.tools[0].type).toBe('web_search_20250305')
    })

    it('cache_control breakpoint lands on last tool (server tool)', async () => {
      mockFetch.mockResolvedValue({
        ok: true,
        status: 200,
        headers: new Headers(),
        body: {
          getReader: () => ({
            read: vi.fn().mockResolvedValue({ done: true, value: undefined }),
            releaseLock: vi.fn(),
          }),
        },
      })

      const customTool = {
        name: 'read_file',
        description: 'Read a file',
        parameters: { type: 'object', properties: {} },
        execute: vi.fn(),
      }

      await collectEvents(
        provider.chat({
          ...minimalParams,
          tools: [customTool],
          serverTools: [{ type: 'web_search_20250305', name: 'web_search' }],
          cacheControl: { type: 'ephemeral' as const },
        }),
      )

      const body = JSON.parse((mockFetch.mock.calls[0] as [string, RequestInit])[1].body as string)
      // Cache control should be on the LAST tool (the server tool)
      expect(body.tools[0].cache_control).toBeUndefined()
      expect(body.tools[1].cache_control).toEqual({ type: 'ephemeral' })
    })
  })

  // =========================================================================
  // Abuse attribution — metadata.user_id
  // =========================================================================

  describe('endUserId → metadata.user_id', () => {
    const emptyStreamResponse = () => ({
      ok: true,
      status: 200,
      headers: new Headers(),
      body: {
        getReader: () => ({
          read: vi.fn().mockResolvedValue({ done: true, value: undefined }),
          releaseLock: vi.fn(),
        }),
      },
    })

    /** The parsed body of the single upstream request this helper provokes. */
    async function sentBody(extra: Record<string, unknown>): Promise<Record<string, unknown>> {
      mockFetch.mockResolvedValue(emptyStreamResponse())
      await collectEvents(provider.chat({ ...minimalParams, ...extra }))
      return JSON.parse((mockFetch.mock.calls[0] as [string, RequestInit])[1].body as string)
    }

    it('forwards the opaque id so Anthropic can action ONE tenant, not the org key', async () => {
      // Without this the provider sees every tenant as the platform, and the only
      // enforcement available to them is suspending the key that serves everyone.
      const body = await sentBody({ endUserId: 'mol_9f2c1ab4' })
      expect(body.metadata).toEqual({ user_id: 'mol_9f2c1ab4' })
    })

    it('omits metadata entirely when no id is supplied (no empty object upstream)', async () => {
      const body = await sentBody({})
      expect(body.metadata).toBeUndefined()
    })
  })

  // =========================================================================
  // Default model
  // =========================================================================

  describe('default model', () => {
    const emptyStreamResponse = () => ({
      ok: true,
      status: 200,
      headers: new Headers(),
      body: {
        getReader: () => ({
          read: vi.fn().mockResolvedValue({ done: true, value: undefined }),
          releaseLock: vi.fn(),
        }),
      },
    })

    /** The parsed body of the single upstream request this helper provokes. */
    async function sentBody(extra: Record<string, unknown>): Promise<Record<string, unknown>> {
      mockFetch.mockResolvedValue(emptyStreamResponse())
      await collectEvents(provider.chat({ ...minimalParams, ...extra }))
      return JSON.parse((mockFetch.mock.calls[0] as [string, RequestInit])[1].body as string)
    }

    it('names the current Opus (claude-opus-5-6) when the caller gives no model', async () => {
      // The workspace gate (verify-model-defaults.mjs, check A) refuses a
      // default the catalog has superseded, so this literal moves with each
      // Opus release: opus-5 → opus-5-5 (2026-09-23), opus-5-5 → opus-5-6
      // (2026-12-21). Every port's own default moves with it in the same commit.
      const body = await sentBody({})
      expect(body.model).toBe('claude-opus-5-6')
    })

    it('sends the model the caller names instead of the default', async () => {
      const body = await sentBody({ model: 'claude-haiku-5-5' })
      expect(body.model).toBe('claude-haiku-5-5')
    })
  })

  // =========================================================================
  // Fast mode (speed: 'fast')
  // =========================================================================

  describe('fast mode', () => {
    const emptyStreamResponse = () => ({
      ok: true,
      status: 200,
      headers: new Headers(),
      body: {
        getReader: () => ({
          read: vi.fn().mockResolvedValue({ done: true, value: undefined }),
          releaseLock: vi.fn(),
        }),
      },
    })

    it("sends speed: 'fast' + the fast-mode beta flag when requested", async () => {
      mockFetch.mockResolvedValue(emptyStreamResponse())
      await collectEvents(provider.chat({ ...minimalParams, speed: 'fast' }))
      const [, init] = mockFetch.mock.calls[0] as [string, RequestInit]
      const body = JSON.parse(init.body as string)
      expect(body.speed).toBe('fast')
      expect((init.headers as Record<string, string>)['anthropic-beta']).toContain(
        'fast-mode-2026-02-01',
      )
    })

    it('sends neither the param nor the beta flag by default', async () => {
      mockFetch.mockResolvedValue(emptyStreamResponse())
      await collectEvents(provider.chat({ ...minimalParams }))
      const [, init] = mockFetch.mock.calls[0] as [string, RequestInit]
      const body = JSON.parse(init.body as string)
      expect(body.speed).toBeUndefined()
      expect((init.headers as Record<string, string>)['anthropic-beta'] ?? '').not.toContain(
        'fast-mode',
      )
    })

    it('allows a keyless custom endpoint and omits the x-api-key header', async () => {
      // No apiKey, but a custom baseUrl (a self-hosted / local server) — the
      // constructor must not throw, and the request must carry no auth header.
      const keyless = createProvider({ baseUrl: 'https://claude.local-proxy.test' })
      mockFetch.mockResolvedValue(emptyStreamResponse())
      await collectEvents(keyless.chat({ ...minimalParams }))
      const [, init] = mockFetch.mock.calls[0] as [string, RequestInit]
      expect((init.headers as Record<string, string>)['x-api-key']).toBeUndefined()
    })
  })

  // =========================================================================
  // tool_choice mapping
  // =========================================================================

  describe('tool_choice mapping', () => {
    const emptyStream = () => ({
      ok: true,
      status: 200,
      headers: new Headers(),
      body: {
        getReader: () => ({
          read: vi.fn().mockResolvedValue({ done: true, value: undefined }),
          releaseLock: vi.fn(),
        }),
      },
    })
    const customTool = {
      name: 'finalize_selection',
      description: 'Finalize',
      parameters: { type: 'object', properties: {}, required: [] },
      execute: vi.fn(),
    }
    const bodyOf = () =>
      JSON.parse((mockFetch.mock.calls[0] as [string, RequestInit])[1].body as string)

    it("maps toolChoice 'required' to { type: 'any' }", async () => {
      mockFetch.mockResolvedValue(emptyStream())
      await collectEvents(
        provider.chat({ ...minimalParams, tools: [customTool], toolChoice: 'required' }),
      )
      expect(bodyOf().tool_choice).toEqual({ type: 'any' })
    })

    it("maps a { type: 'tool', name } toolChoice to a forced specific tool", async () => {
      mockFetch.mockResolvedValue(emptyStream())
      await collectEvents(
        provider.chat({
          ...minimalParams,
          tools: [customTool],
          toolChoice: { type: 'tool', name: 'finalize_selection' },
        }),
      )
      // Regression: 'required' ({type:'any'}) let the model drift to another tool;
      // forcing the exact tool is how selection guarantees a commit on its last turn.
      expect(bodyOf().tool_choice).toEqual({ type: 'tool', name: 'finalize_selection' })
    })

    it('omits tool_choice when none is given (model decides)', async () => {
      mockFetch.mockResolvedValue(emptyStream())
      await collectEvents(provider.chat({ ...minimalParams, tools: [customTool] }))
      expect(bodyOf().tool_choice).toBeUndefined()
    })
  })

  // =========================================================================
  // Thinking / effort mapping
  // =========================================================================

  describe('thinking / effort mapping', () => {
    const emptyStream = () => ({
      ok: true,
      status: 200,
      headers: new Headers(),
      body: {
        getReader: () => ({
          read: vi.fn().mockResolvedValue({ done: true, value: undefined }),
          releaseLock: vi.fn(),
        }),
      },
    })
    const bodyOf = () =>
      JSON.parse((mockFetch.mock.calls[0] as [string, RequestInit])[1].body as string)
    const headersOf = () =>
      (mockFetch.mock.calls[0] as [string, RequestInit])[1].headers as Record<string, string>

    it('native effort → adaptive thinking + output_config.effort (no budget_tokens, no beta)', async () => {
      mockFetch.mockResolvedValue(emptyStream())
      await collectEvents(
        provider.chat({
          ...minimalParams,
          model: 'claude-sonnet-5',
          thinking: { type: 'enabled', budgetTokens: 16_000, effort: 'high' },
        }),
      )
      const body = bodyOf()
      // budget_tokens is REJECTED (400) on Fable 5 / Opus 4.8 / Sonnet 5 —
      // adaptive + output_config.effort is the only valid shape.
      expect(body.thinking).toEqual({ type: 'adaptive' })
      expect(body.output_config).toEqual({ effort: 'high' })
      // Adaptive thinking interleaves automatically — no beta flag needed.
      expect(headersOf()['anthropic-beta']).toBeUndefined()
    })

    it('no native effort → legacy budget_tokens + interleaved-thinking beta (Haiku 4.5 path)', async () => {
      mockFetch.mockResolvedValue(emptyStream())
      await collectEvents(
        provider.chat({
          ...minimalParams,
          model: 'claude-haiku-4-5-20251001',
          thinking: { type: 'enabled', budgetTokens: 8_000 },
        }),
      )
      const body = bodyOf()
      expect(body.thinking).toEqual({ type: 'enabled', budget_tokens: 8_000 })
      expect(body.output_config).toBeUndefined()
      expect(headersOf()['anthropic-beta']).toContain('interleaved-thinking-2025-05-14')
    })

    it('thinking omitted → temperature passes through, no thinking config', async () => {
      mockFetch.mockResolvedValue(emptyStream())
      await collectEvents(provider.chat({ ...minimalParams, temperature: 0.5 }))
      const body = bodyOf()
      expect(body.thinking).toBeUndefined()
      expect(body.output_config).toBeUndefined()
      expect(body.temperature).toBe(0.5)
    })
  })

  // =========================================================================
  // Base URL fallback
  // =========================================================================

  describe('base URL resolution', () => {
    const okStreamResponse = () => ({
      ok: true,
      status: 200,
      headers: new Headers(),
      body: {
        getReader: () => ({
          read: vi.fn().mockResolvedValue({ done: true, value: undefined }),
          releaseLock: vi.fn(),
        }),
      },
    })

    it('honours ANTHROPIC_BASE_URL env var', async () => {
      const prev = process.env.ANTHROPIC_BASE_URL
      process.env.ANTHROPIC_BASE_URL = 'https://gateway.broker'
      try {
        mockFetch.mockResolvedValue(okStreamResponse())
        const envProvider = createProvider({ apiKey: 'k' })
        await collectEvents(envProvider.chat(minimalParams))
        expect((mockFetch.mock.calls[0] as [string, RequestInit])[0]).toBe(
          'https://gateway.broker/v1/messages',
        )
      } finally {
        if (prev === undefined) delete process.env.ANTHROPIC_BASE_URL
        else process.env.ANTHROPIC_BASE_URL = prev
      }
    })

    it('config.baseUrl takes precedence over ANTHROPIC_BASE_URL env var', async () => {
      const prev = process.env.ANTHROPIC_BASE_URL
      process.env.ANTHROPIC_BASE_URL = 'https://env.broker'
      try {
        mockFetch.mockResolvedValue(okStreamResponse())
        const cfgProvider = createProvider({ apiKey: 'k', baseUrl: 'https://config.broker' })
        await collectEvents(cfgProvider.chat(minimalParams))
        expect((mockFetch.mock.calls[0] as [string, RequestInit])[0]).toBe(
          'https://config.broker/v1/messages',
        )
      } finally {
        if (prev === undefined) delete process.env.ANTHROPIC_BASE_URL
        else process.env.ANTHROPIC_BASE_URL = prev
      }
    })
  })

  // =========================================================================
  // Default timeout
  // =========================================================================

  describe('default timeout signal', () => {
    it('sets default 5-minute timeout signal when no caller signal provided', async () => {
      mockFetch.mockResolvedValue({
        ok: true,
        status: 200,
        headers: new Headers(),
        body: {
          getReader: () => ({
            read: vi.fn().mockResolvedValue({ done: true, value: undefined }),
            releaseLock: vi.fn(),
          }),
        },
      })

      // The signal's own deadline is not observable (`AbortSignal.timeout` does
      // not expose its delay, and it is not driven by the faked setTimeout), so
      // asserting only that SOME signal exists would pass for any duration —
      // including one that aborts mid-turn. Watching the call is the only way
      // to pin the 5 minutes the name claims; the delays are copied out before
      // the spy is restored, which clears its record.
      const timeoutSpy = vi.spyOn(AbortSignal, 'timeout')
      let timeoutDelays: unknown[]
      try {
        await collectEvents(provider.chat(minimalParams))
        timeoutDelays = timeoutSpy.mock.calls.map((call) => call[0])
      } finally {
        timeoutSpy.mockRestore()
      }

      expect(timeoutDelays).toEqual([5 * 60 * 1000])
      expect(mockFetch).toHaveBeenCalledTimes(1)
      const callArgs = mockFetch.mock.calls[0] as [string, RequestInit]
      const init = callArgs[1]
      // A signal must be present even when the caller doesn't provide one
      expect(init.signal).toBeDefined()
      expect(init.signal).toBeInstanceOf(AbortSignal)
      // It should not already be aborted (5-minute timeout hasn't elapsed)
      expect(init.signal!.aborted).toBe(false)
    })

    it('caller-provided signal overrides default timeout', async () => {
      const callerController = new AbortController()
      const callerSignal = callerController.signal

      mockFetch.mockResolvedValue({
        ok: true,
        status: 200,
        headers: new Headers(),
        body: {
          getReader: () => ({
            read: vi.fn().mockResolvedValue({ done: true, value: undefined }),
            releaseLock: vi.fn(),
          }),
        },
      })

      await collectEvents(provider.chat({ ...minimalParams, signal: callerSignal }))

      expect(mockFetch).toHaveBeenCalledTimes(1)
      const callArgs = mockFetch.mock.calls[0] as [string, RequestInit]
      const init = callArgs[1]
      // The signal passed to fetch should be the CALLER's signal, not the default
      expect(init.signal).toBe(callerSignal)
    })
  })
})

describe('AnthropicAIProvider — tool-input streaming events', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', mockFetch)
    vi.clearAllMocks()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  const provider = createProvider({ apiKey: 'k', baseUrl: 'https://test.api' })

  /** Mocks a streaming SSE response from an array of Anthropic event objects. */
  function streamResponse(events: Array<Record<string, unknown>>): Record<string, unknown> {
    const text = events.map((e) => `data: ${JSON.stringify(e)}`).join('\n') + '\n'
    const bytes = new TextEncoder().encode(text)
    let sent = false
    return {
      ok: true,
      status: 200,
      headers: new Headers(),
      body: {
        getReader: () => ({
          read: () => {
            if (sent) return Promise.resolve({ done: true, value: undefined })
            sent = true
            return Promise.resolve({ done: false, value: bytes })
          },
          releaseLock: () => {},
        }),
      },
    }
  }

  it('emits tool_use_start, then tool_input_delta chunks, then the final tool_use', async () => {
    mockFetch.mockResolvedValue(
      streamResponse([
        { type: 'message_start', message: { usage: { input_tokens: 10 } } },
        {
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'tool_use', id: 'tool_1', name: 'write_file' },
        },
        {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'input_json_delta', partial_json: '{"path":"a.ts",' },
        },
        {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'input_json_delta', partial_json: '"content":"hi"}' },
        },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', usage: { output_tokens: 5 } },
        { type: 'message_stop' },
      ]),
    )

    const events = await collectEvents(
      provider.chat({ messages: [{ role: 'user' as const, content: 'go' }] }),
    )

    // The tool start surfaces immediately with id + name, before the input.
    expect(events.find((e) => e.type === 'tool_use_start')).toMatchObject({
      type: 'tool_use_start',
      id: 'tool_1',
      name: 'write_file',
    })

    // Each input chunk streams as a tool_input_delta carrying real progress —
    // a char count, not the content. The counts sum to the full input length.
    const deltas = events.filter((e) => e.type === 'tool_input_delta')
    expect(deltas.length).toBe(2)
    expect(deltas.every((d) => d.id === 'tool_1')).toBe(true)
    expect(deltas.reduce((sum, d) => sum + (d.chars as number), 0)).toBe(
      '{"path":"a.ts","content":"hi"}'.length,
    )

    // The final tool_use carries the fully-parsed input (drives execution).
    expect(events.find((e) => e.type === 'tool_use')).toMatchObject({
      type: 'tool_use',
      id: 'tool_1',
      name: 'write_file',
      input: { path: 'a.ts', content: 'hi' },
    })

    // Ordering: start → deltas → final tool_use.
    const iStart = events.findIndex((e) => e.type === 'tool_use_start')
    const iFirstDelta = events.findIndex((e) => e.type === 'tool_input_delta')
    const iUse = events.findIndex((e) => e.type === 'tool_use')
    expect(iStart).toBeLessThan(iFirstDelta)
    expect(iFirstDelta).toBeLessThan(iUse)

    // The input chunks must NOT have degraded into silent keep_alives.
    expect(events.some((e) => e.type === 'keep_alive')).toBe(false)
  })

  it('reports usage.server_tool_use.web_search_requests as webSearchRequests (billed per search)', async () => {
    mockFetch.mockResolvedValue(
      streamResponse([
        { type: 'message_start', message: { usage: { input_tokens: 10 } } },
        {
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'server_tool_use', id: 'srv_1', name: 'web_search' },
        },
        { type: 'content_block_stop', index: 0 },
        {
          type: 'message_delta',
          usage: { output_tokens: 5, server_tool_use: { web_search_requests: 2 } },
        },
        { type: 'message_stop' },
      ]),
    )
    const events = await collectEvents(
      provider.chat({ messages: [{ role: 'user' as const, content: 'go' }] }),
    )
    // The reported count wins over the one block seen (it is what is billed).
    expect(events.find((e) => e.type === 'done')).toMatchObject({
      usage: { inputTokens: 10, outputTokens: 5, webSearchRequests: 2 },
    })
  })

  it('counts web_search blocks when the stream is cut before the count is reported', async () => {
    mockFetch.mockResolvedValue(
      streamResponse([
        { type: 'message_start', message: { usage: { input_tokens: 10 } } },
        {
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'server_tool_use', id: 'srv_1', name: 'web_search' },
        },
        { type: 'content_block_stop', index: 0 },
      ]),
    )
    const events = await collectEvents(
      provider.chat({ messages: [{ role: 'user' as const, content: 'go' }] }),
    )
    expect(events.find((e) => e.type === 'done')).toMatchObject({
      usage: { webSearchRequests: 1 },
    })
  })

  it('surfaces a MID-STREAM `overloaded_error` event as an `error` (not a silent drop + misleading `done`)', async () => {
    // Anthropic sends `overloaded_error` as an SSE `error` event AFTER the 200 OK
    // during high load — the streaming analogue of an HTTP 529. It must NOT be
    // swallowed: a truncated turn reported as a successful `done` would look
    // complete to the executor and skip the overload/retry recovery.
    mockFetch.mockResolvedValue(
      streamResponse([
        { type: 'message_start', message: { usage: { input_tokens: 10 } } },
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'partial' } },
        { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } },
      ]),
    )

    const events = await collectEvents(
      provider.chat({ messages: [{ role: 'user' as const, content: 'go' }] }),
    )

    // The partial text before the error still streamed…
    expect(events.find((e) => e.type === 'text')).toMatchObject({
      type: 'text',
      content: 'partial',
    })

    // …then a real error event is yielded with the overload-specific message.
    const errorEvent = events.find((e) => e.type === 'error')
    expect(errorEvent).toBeDefined()
    expect(errorEvent!.message).toBe(
      'AI service is temporarily overloaded. Please try again in a moment.',
    )
    expect(errorEvent!.errorKey).toBe('ai.error.apiError')

    // Critically: NO misleading `done` after the error — otherwise the truncated
    // turn reads as a successful completion and recovery never fires.
    expect(events.some((e) => e.type === 'done')).toBe(false)
    // The error is the LAST event.
    expect(events[events.length - 1].type).toBe('error')
  })

  it('a generic mid-stream `error` event (no overloaded/rate-limit type) yields the generic actionable message', async () => {
    mockFetch.mockResolvedValue(
      streamResponse([
        { type: 'message_start', message: { usage: { input_tokens: 10 } } },
        { type: 'error', error: { type: 'api_error', message: 'Internal server error' } },
      ]),
    )

    const events = await collectEvents(
      provider.chat({ messages: [{ role: 'user' as const, content: 'go' }] }),
    )

    const errorEvent = events.find((e) => e.type === 'error')
    expect(errorEvent).toBeDefined()
    expect(errorEvent!.message).toBe('AI service error. Please try again.')
    expect(events.some((e) => e.type === 'done')).toBe(false)
  })

  it('CANCELS the response body when a mid-stream `error` event stops the stream early', async () => {
    // The generator returns at the SSE `error` event while the body still has
    // unread stream behind it. A live-but-unread body holds its connection out
    // of the pool until GC reclaims it — every truncated-by-overload turn would
    // strand one socket (the same release the retry loop applies to discarded
    // 429 bodies).
    const cancel = vi.fn().mockResolvedValue(undefined)
    const releaseLock = vi.fn()
    const text =
      'data: ' +
      JSON.stringify({ type: 'message_start', message: { usage: { input_tokens: 10 } } }) +
      '\n' +
      'data: ' +
      JSON.stringify({
        type: 'error',
        error: { type: 'overloaded_error', message: 'Overloaded' },
      }) +
      '\n'
    let sent = false
    mockFetch.mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Headers(),
      body: {
        getReader: () => ({
          read: () => {
            if (sent) return Promise.resolve({ done: true, value: undefined })
            sent = true
            return Promise.resolve({ done: false, value: new TextEncoder().encode(text) })
          },
          cancel,
          releaseLock,
        }),
      },
    })

    const events = await collectEvents(
      provider.chat({ messages: [{ role: 'user' as const, content: 'go' }] }),
    )

    expect(events.find((e) => e.type === 'error')).toBeDefined()
    // The unread remainder of the body was released, then the lock dropped.
    expect(cancel).toHaveBeenCalledTimes(1)
    expect(releaseLock).toHaveBeenCalledTimes(1)
    expect(events.some((e) => e.type === 'done')).toBe(false)
  })

  it('a body that dies MID-STREAM yields the error event instead of a raw TypeError escaping the generator', async () => {
    // A connection reset / proxy cut after the 200 OK rejects reader.read().
    // The HTTP-level and SSE-error paths both answer with the sanitized error
    // event; the mid-stream body death used to be the one failure that threw
    // raw out of chat() — no errorKey, an internal "terminated" message, and
    // caller logic keyed on error events never fired.
    mockFetch.mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Headers(),
      body: {
        getReader: () => ({
          read: () => Promise.reject(new TypeError('terminated')),
          releaseLock: () => {},
        }),
      },
    })

    const events = await collectEvents(
      provider.chat({ messages: [{ role: 'user' as const, content: 'go' }] }),
    )

    expect(events.find((e) => e.type === 'error')).toMatchObject({
      type: 'error',
      message: 'AI service error. Please try again.',
      errorKey: 'ai.error.apiError',
    })
    // No misleading done after the failure.
    expect(events.some((e) => e.type === 'done')).toBe(false)
  })

  it('the provider default timeout firing mid-stream yields the error event (the caller never aborted)', async () => {
    // Same shape as the network death, driven by the provider's OWN 5-minute
    // timeout (no caller signal passed): the raw TimeoutError must not escape.
    mockFetch.mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Headers(),
      body: {
        getReader: () => ({
          read: () =>
            Promise.reject(
              new DOMException('The operation was aborted due to timeout', 'TimeoutError'),
            ),
          releaseLock: () => {},
        }),
      },
    })

    const events = await collectEvents(
      provider.chat({ messages: [{ role: 'user' as const, content: 'go' }] }),
    )

    expect(events.find((e) => e.type === 'error')).toMatchObject({
      type: 'error',
      errorKey: 'ai.error.apiError',
    })
  })

  it('yields the sanitized error event when the request fails before any response arrives', async () => {
    // A transport failure BEFORE the headers — DNS, TLS, ECONNREFUSED, a proxy
    // cut — rejects `fetch` itself. Every other failure of chat() answers with
    // this sanitized event (HTTP errors, a mid-stream body death, a non-JSON 2xx
    // body); the raw `TypeError: fetch failed` was the one phase that escaped the
    // generator instead, carrying no errorKey.
    mockFetch.mockRejectedValue(new TypeError('fetch failed'))

    const events = await collectEvents(
      provider.chat({ messages: [{ role: 'user' as const, content: 'go' }] }),
    )

    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      type: 'error',
      message: 'AI service error. Please try again.',
      errorKey: 'ai.error.apiError',
    })
    // One attempt: a request that never reached the API is not a retryable
    // rate-limit answer, and the retry loop never sees its status.
    expect(mockFetch).toHaveBeenCalledTimes(1)
  })

  it('types the provider DEFAULT timeout firing before the response as the sanitized error event', async () => {
    // The same provider-owned 5-minute AbortSignal.timeout the mid-stream test
    // above covers, firing one phase earlier: while awaiting the response
    // headers. `params.signal` is unset, so this is the bond's own deadline, not
    // the caller's abort — it must answer with the error event, never a raw
    // TimeoutError.
    mockFetch.mockRejectedValue(
      new DOMException('The operation was aborted due to timeout', 'TimeoutError'),
    )

    const events = await collectEvents(
      provider.chat({ messages: [{ role: 'user' as const, content: 'go' }] }),
    )

    expect(events.find((e) => e.type === 'error')).toMatchObject({
      type: 'error',
      errorKey: 'ai.error.apiError',
    })
  })

  it('rethrows when the CALLER aborted before any response arrived', async () => {
    // The caller's own abort stays the caller's to handle in this phase too,
    // exactly as it is mid-stream: the bond never converts it into an API-error
    // event on their behalf.
    const controller = new AbortController()
    controller.abort()
    mockFetch.mockRejectedValue(new DOMException('This operation was aborted', 'AbortError'))

    await expect(
      collectEvents(
        provider.chat({
          messages: [{ role: 'user' as const, content: 'go' }],
          signal: controller.signal,
        }),
      ),
    ).rejects.toThrow(/aborted/)
  })

  it('rethrows when the CALLER signal aborted mid-stream (the caller owns that abort)', async () => {
    const controller = new AbortController()
    mockFetch.mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Headers(),
      body: {
        getReader: () => ({
          read: () => {
            controller.abort()
            return Promise.reject(new DOMException('This operation was aborted', 'AbortError'))
          },
          releaseLock: () => {},
        }),
      },
    })

    await expect(
      collectEvents(
        provider.chat({
          messages: [{ role: 'user' as const, content: 'go' }],
          signal: controller.signal,
        }),
      ),
    ).rejects.toThrow()
    // The caller's abort is not reported as an API error event on top.
  })
})

describe('secret registration', () => {
  it('registers ANTHROPIC_API_KEY in the @molecule/api-secrets registry', async () => {
    await import('../index.js')
    const { getSecretDefinition } = await import('@molecule/api-secrets')
    expect(getSecretDefinition('ANTHROPIC_API_KEY')).toBeDefined()
  })
})

describe('createProvider — fail-fast on a missing API key', () => {
  it('throws naming ANTHROPIC_API_KEY when neither config.apiKey nor the env var is set', () => {
    // Regression: a missing key used to silently send the request with an
    // empty key, surfacing only as a sanitized 401 "AI service configuration
    // error." — the env var name was never surfaced, so the caller had to
    // guess which secret was missing.
    // ANTHROPIC_BASE_URL must be cleared too: a custom endpoint suppresses the
    // fail-fast (proxy auth can come another way), and GLM agent processes
    // inherit a base URL pointing at their own z.ai endpoint — without this
    // the test silently passes in those shells.
    const prevKey = process.env.ANTHROPIC_API_KEY
    const prevBase = process.env.ANTHROPIC_BASE_URL
    delete process.env.ANTHROPIC_API_KEY
    delete process.env.ANTHROPIC_BASE_URL
    try {
      expect(() => createProvider()).toThrow(/ANTHROPIC_API_KEY/)
    } finally {
      if (prevKey === undefined) delete process.env.ANTHROPIC_API_KEY
      else process.env.ANTHROPIC_API_KEY = prevKey
      if (prevBase === undefined) delete process.env.ANTHROPIC_BASE_URL
      else process.env.ANTHROPIC_BASE_URL = prevBase
    }
  })

  it('does not throw when apiKey is supplied via config', () => {
    expect(() => createProvider({ apiKey: 'k' })).not.toThrow()
  })

  it('does not throw when ANTHROPIC_API_KEY is set in the environment', () => {
    const prev = process.env.ANTHROPIC_API_KEY
    process.env.ANTHROPIC_API_KEY = 'env-key'
    try {
      expect(() => createProvider()).not.toThrow()
    } finally {
      if (prev === undefined) delete process.env.ANTHROPIC_API_KEY
      else process.env.ANTHROPIC_API_KEY = prev
    }
  })
})

describe('AnthropicAIProvider — non-streaming response (stream: false)', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', mockFetch)
    vi.clearAllMocks()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  const provider = createProvider({ apiKey: 'k', baseUrl: 'https://test.api' })

  /** Mocks a non-streaming JSON Response for the Anthropic Messages API. */
  function jsonResponse(body: Record<string, unknown>): Record<string, unknown> {
    return {
      ok: true,
      status: 200,
      headers: new Headers(),
      json: vi.fn().mockResolvedValue(body),
    }
  }

  it('yields a thinking event for a thinking content block (previously silently dropped)', async () => {
    // Regression: parseNonStreamingResponse only handled 'text' and
    // 'tool_use' blocks — a 'thinking' block (present when stream:false is
    // used with thinking enabled) was silently dropped with no signal, even
    // though the streaming path yields the equivalent thinking_delta events.
    mockFetch.mockResolvedValue(
      jsonResponse({
        content: [
          { type: 'thinking', thinking: 'Let me work through this step by step.' },
          { type: 'text', text: 'The answer is 42.' },
        ],
        usage: { input_tokens: 10, output_tokens: 5 },
      }),
    )

    const events = await collectEvents(
      provider.chat({
        messages: [{ role: 'user' as const, content: 'What is the answer?' }],
        stream: false,
      }),
    )

    expect(events.find((e) => e.type === 'thinking')).toMatchObject({
      type: 'thinking',
      content: 'Let me work through this step by step.',
    })
    expect(events.find((e) => e.type === 'text')).toMatchObject({
      type: 'text',
      content: 'The answer is 42.',
    })
    // Thinking must be emitted BEFORE the final text, mirroring the model's
    // actual reasoning-then-answer order (and the streaming path's ordering).
    const iThinking = events.findIndex((e) => e.type === 'thinking')
    const iText = events.findIndex((e) => e.type === 'text')
    expect(iThinking).toBeLessThan(iText)
  })

  it('passes the provider-reported usage.speed through to done.usage (fast-mode metering)', async () => {
    // Metering prices the SERVED tier — a fast-served turn must carry
    // speed: 'fast' on its usage, and a standard turn must carry nothing.
    mockFetch.mockResolvedValue(
      jsonResponse({
        content: [{ type: 'text', text: 'ok' }],
        usage: { input_tokens: 10, output_tokens: 5, speed: 'fast' },
      }),
    )
    const events = await collectEvents(
      provider.chat({
        messages: [{ role: 'user' as const, content: 'hi' }],
        stream: false,
        speed: 'fast',
      }),
    )
    expect(events.find((e) => e.type === 'done')).toMatchObject({
      usage: { inputTokens: 10, outputTokens: 5, speed: 'fast' },
    })
  })

  it('omits usage.speed when the provider does not report one', async () => {
    mockFetch.mockResolvedValue(
      jsonResponse({
        content: [{ type: 'text', text: 'ok' }],
        usage: { input_tokens: 10, output_tokens: 5 },
      }),
    )
    const events = await collectEvents(
      provider.chat({ messages: [{ role: 'user' as const, content: 'hi' }], stream: false }),
    )
    const done = events.find((e) => e.type === 'done') as { usage?: { speed?: string } }
    expect(done.usage).toBeDefined()
    expect(done.usage!.speed).toBeUndefined()
  })

  it('reports non-streaming web searches from usage.server_tool_use', async () => {
    mockFetch.mockResolvedValue(
      jsonResponse({
        content: [{ type: 'text', text: 'ok' }],
        usage: { input_tokens: 10, output_tokens: 5, server_tool_use: { web_search_requests: 3 } },
      }),
    )
    const events = await collectEvents(
      provider.chat({ messages: [{ role: 'user' as const, content: 'hi' }], stream: false }),
    )
    expect(events.find((e) => e.type === 'done')).toMatchObject({
      usage: { webSearchRequests: 3 },
    })
  })

  it('reads the tier from usage.service_tier when usage.speed is absent (live wire format)', async () => {
    // The live API reports the tier as `service_tier` (observed 2026-07-31 on
    // a streaming message_start: service_tier: "standard"); the fast-mode docs
    // name `speed`. The bond reads both so either wire spelling meters.
    mockFetch.mockResolvedValue(
      jsonResponse({
        content: [{ type: 'text', text: 'ok' }],
        usage: { input_tokens: 10, output_tokens: 5, service_tier: 'fast' },
      }),
    )
    const events = await collectEvents(
      provider.chat({
        messages: [{ role: 'user' as const, content: 'hi' }],
        stream: false,
        speed: 'fast',
      }),
    )
    expect(events.find((e) => e.type === 'done')).toMatchObject({
      usage: { inputTokens: 10, outputTokens: 5, speed: 'fast' },
    })
  })
})

// ---------------------------------------------------------------------------
// System-role message folding — Anthropic's API takes the system prompt in the
// top-level `system` field only, never as an inline message, so a
// `role: 'system'` ChatMessage must be folded into that field instead of
// being dropped.
// ---------------------------------------------------------------------------
describe('chat() — system-role message folding', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', mockFetch)
    vi.clearAllMocks()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  const provider = createProvider({ apiKey: 'k', baseUrl: 'https://test.api' })

  /** Mocks a non-streaming JSON Response for the Anthropic Messages API. */
  function jsonResponse(body: Record<string, unknown>): Record<string, unknown> {
    return {
      ok: true,
      status: 200,
      headers: new Headers(),
      json: vi.fn().mockResolvedValue(body),
    }
  }

  /** Drains one non-streaming call and returns the JSON request body. */
  async function sentBody(params: {
    messages: Array<{ role: string; content: unknown }>
    system?: string
  }): Promise<Record<string, unknown>> {
    mockFetch.mockResolvedValue(
      jsonResponse({ content: [{ type: 'text', text: 'ok' }], usage: {} }),
    )
    await collectEvents(provider.chat({ ...params, stream: false }))
    return JSON.parse((mockFetch.mock.calls[0] as [string, RequestInit])[1].body as string)
  }

  it('folds a system-role message into the system field when no system parameter is given', async () => {
    const body = await sentBody({
      messages: [
        { role: 'system', content: 'Answer with one word.' },
        { role: 'user', content: 'hello' },
      ],
    })
    expect(body.system).toBe('Answer with one word.')
    expect(body.messages).toEqual([{ role: 'user', content: 'hello' }])
  })

  it('puts the system parameter first and the system-role message text after it', async () => {
    const body = await sentBody({
      system: 'Be brief.',
      messages: [
        { role: 'user', content: 'pick a color' },
        { role: 'system', content: 'Answer only in French.' },
        { role: 'user', content: 'hello' },
      ],
    })
    expect(body.system).toBe('Be brief.\n\nAnswer only in French.')
    expect(body.messages).toEqual([
      { role: 'user', content: 'pick a color' },
      { role: 'user', content: 'hello' },
    ])
  })

  it('folds the text parts of a system-role message carrying content blocks (non-text blocks skipped)', async () => {
    const body = await sentBody({
      messages: [
        {
          role: 'system',
          content: [
            { type: 'text', text: 'Rules apply.' },
            { type: 'document', mediaType: 'application/pdf', data: 'x' },
            { type: 'text', text: 'Be honest.' },
          ],
        },
        { role: 'user', content: 'hello' },
      ],
    })
    expect(body.system).toBe('Rules apply.\n\nBe honest.')
    expect(body.messages).toEqual([{ role: 'user', content: 'hello' }])
  })

  it('sends no system field when neither a system parameter nor a system-role message is given', async () => {
    const body = await sentBody({ messages: [{ role: 'user', content: 'hello' }] })
    expect(body).not.toHaveProperty('system')
    expect(body.messages).toEqual([{ role: 'user', content: 'hello' }])
  })
})

// ---------------------------------------------------------------------------
// Per-call correlation — a reply is nameable to the request that asked for it
// ---------------------------------------------------------------------------
// 2026-10-16 (x0 `xr-molecule-flash-m87`): a conversation was handed a complete
// foreign completion on a stream whose own usage matched its context exactly,
// and nothing recorded which upstream response it was. These pin both halves:
// the request carries OUR id, and the reply reports the provider's own.
describe('chat() — per-call correlation', () => {
  beforeEach(() => {
    mockFetch.mockReset()
    vi.stubGlobal('fetch', mockFetch)
  })

  /** An SSE Response built from Anthropic event objects. */
  function sseResponseOf(
    events: Array<Record<string, unknown>>,
    headers: Record<string, string> = {},
  ): Response {
    const text = events.map((e) => `data: ${JSON.stringify(e)}`).join('\n') + '\n'
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(text))
        controller.close()
      },
    })
    return new Response(body, {
      status: 200,
      headers: { 'content-type': 'text/event-stream', ...headers },
    })
  }

  it('sends the caller’s request id and reports the message it produced on done', async () => {
    mockFetch.mockResolvedValue(
      sseResponseOf([
        {
          type: 'message_start',
          message: { id: 'msg_abc', model: 'claude-served', usage: { input_tokens: 10 } },
        },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'hi' } },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } },
      ]),
    )
    let done: { provider?: Record<string, string> } | undefined
    for await (const event of createProvider({ apiKey: 'k', baseUrl: 'https://test.api' }).chat({
      messages: [{ role: 'user', content: 'hi' }],
      stream: true,
      requestId: 'req-abc',
    })) {
      if (event.type === 'done') done = event as unknown as { provider?: Record<string, string> }
    }
    const init = (mockFetch.mock.calls[0] as [string, RequestInit])[1]
    expect((init.headers as Record<string, string>)['X-Mol-Request-Id']).toBe('req-abc')
    expect(done?.provider).toEqual(
      expect.objectContaining({
        requestId: 'req-abc',
        responseId: 'msg_abc',
        model: 'claude-served',
      }),
    )
  })

  it('records the request-id header the API returns as the trace id', async () => {
    mockFetch.mockResolvedValue(
      sseResponseOf([{ type: 'message_delta', delta: { stop_reason: 'end_turn' } }], {
        'request-id': 'req_011CABCDEF',
      }),
    )
    let done: { provider?: Record<string, string> } | undefined
    for await (const event of createProvider({ apiKey: 'k', baseUrl: 'https://test.api' }).chat({
      messages: [{ role: 'user', content: 'hi' }],
      stream: true,
      requestId: 'req-abc',
    })) {
      if (event.type === 'done') done = event as unknown as { provider?: Record<string, string> }
    }
    expect(done?.provider?.traceId).toBe('req_011CABCDEF')
  })

  it('refuses a reply that echoes an identity which is not ours', async () => {
    mockFetch.mockResolvedValue(
      sseResponseOf([
        {
          type: 'message_start',
          request_id: 'somebody-elses',
          message: { id: 'msg_abc', model: 'claude-served', usage: { input_tokens: 10 } },
        },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'hi' } },
      ]),
    )
    let sawText = false
    let sawError = false
    for await (const event of createProvider({ apiKey: 'k', baseUrl: 'https://test.api' }).chat({
      messages: [{ role: 'user', content: 'hi' }],
      stream: true,
      requestId: 'req-abc',
    })) {
      if (event.type === 'text') sawText = true
      if (event.type === 'error') sawError = true
    }
    expect(sawError).toBe(true)
    expect(sawText).toBe(false)
  })
})
