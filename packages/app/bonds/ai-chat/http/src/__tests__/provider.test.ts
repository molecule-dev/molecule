vi.mock('@molecule/app-i18n', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  t: vi.fn(
    (_key: string, _values?: unknown, opts?: { defaultValue?: string }) =>
      opts?.defaultValue ?? _key,
  ),
}))

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { ChatAttachment } from '@molecule/app-ai-chat'

import { createProvider, HttpChatProvider } from '../provider.js'

function createMockStreamResponse(lines: string[]): Record<string, unknown> {
  const encoder = new TextEncoder()
  const body = lines.join('\n') + '\n'
  const chunks = [encoder.encode(body)]
  let readIndex = 0

  return {
    ok: true,
    status: 200,
    statusText: 'OK',
    body: {
      getReader: () => ({
        read: vi.fn().mockImplementation(() => {
          if (readIndex < chunks.length) {
            return Promise.resolve({ done: false, value: chunks[readIndex++] })
          }
          return Promise.resolve({ done: true, value: undefined })
        }),
        releaseLock: vi.fn(),
      }),
    },
  }
}

describe('@molecule/app-ai-chat-http', () => {
  const mockFetch = vi.fn()

  beforeEach(() => {
    vi.stubGlobal('fetch', mockFetch)
    vi.clearAllMocks()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  const defaultConfig = {
    endpoint: '/api/chat',
    model: 'test-model',
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any

  describe('sendMessage — 409 handling', () => {
    const conflict = (body: string): Record<string, unknown> => {
      const text = vi.fn().mockResolvedValueOnce(body).mockRejectedValue(new Error('body used'))
      return { ok: false, status: 409, statusText: 'Conflict', text, body: null }
    }

    afterEach(() => {
      vi.useRealTimers()
    })

    it('shows a 409 with an errorKey at once, with the server sentence', async () => {
      const sentence = 'This project is being deleted.'
      mockFetch.mockResolvedValue(
        conflict(JSON.stringify({ error: sentence, errorKey: 'project.deleting' })),
      )
      const onEvent = vi.fn()

      await new HttpChatProvider().sendMessage('Hi', defaultConfig, onEvent)

      expect(mockFetch).toHaveBeenCalledTimes(1)
      const err = onEvent.mock.calls.find(([e]) => e.type === 'error')?.[0]
      expect(err).toMatchObject({ status: 409, message: sentence })
    })

    it('retries the lock-held 409 (no errorKey) and then streams', async () => {
      vi.useFakeTimers()
      mockFetch
        .mockResolvedValueOnce(
          conflict(JSON.stringify({ error: 'A chat request is already in progress' })),
        )
        .mockResolvedValueOnce(createMockStreamResponse(['data: {"type":"done"}']))
      const onEvent = vi.fn()

      const p = new HttpChatProvider().sendMessage('Hi', defaultConfig, onEvent)
      await vi.runAllTimersAsync()
      await p

      expect(mockFetch).toHaveBeenCalledTimes(2)
      expect(onEvent.mock.calls.some(([e]) => e.type === 'error')).toBe(false)
    })

    it("reports the server's text when the lock-held 409 never clears", async () => {
      vi.useFakeTimers()
      const sentence = 'A chat request is already in progress for this conversation'
      mockFetch.mockImplementation(() =>
        Promise.resolve(conflict(JSON.stringify({ error: sentence }))),
      )
      const onEvent = vi.fn()

      const p = new HttpChatProvider().sendMessage('Hi', defaultConfig, onEvent)
      await vi.runAllTimersAsync()
      await p

      expect(mockFetch).toHaveBeenCalledTimes(11)
      const err = onEvent.mock.calls.find(([e]) => e.type === 'error')?.[0]
      expect(err.message).toBe(sentence)
    })

    it('a resume send asks for the event stream so the server can attach it to a live turn', async () => {
      mockFetch.mockResolvedValue(
        createMockStreamResponse([
          'data: {"type":"attached","messageId":"m1"}',
          'data: {"type":"token","content":"more"}',
          'data: {"type":"done"}',
        ]),
      )
      const onEvent = vi.fn()

      await new HttpChatProvider().sendMessage('', { ...defaultConfig, resume: true }, onEvent)

      expect(mockFetch).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          headers: expect.objectContaining({ Accept: 'text/event-stream' }),
        }),
      )
      expect(onEvent.mock.calls.some(([e]) => e.type === 'attached')).toBe(true)
      expect(onEvent.mock.calls.some(([e]) => e.type === 'error')).toBe(false)
    })

    it('a NEW send does not ask for the event stream (its 409 must retry, not attach)', async () => {
      mockFetch.mockResolvedValue(createMockStreamResponse(['data: {"type":"done"}']))

      await new HttpChatProvider().sendMessage('Hi', defaultConfig, vi.fn())

      const headers = mockFetch.mock.calls[0][1].headers as Record<string, string>
      expect(headers.Accept).toBeUndefined()
    })
  })

  describe('sendMessage', () => {
    it('should send POST request with message and model', async () => {
      mockFetch.mockResolvedValue(
        createMockStreamResponse([
          'data: {"type":"token","content":"Hello"}',
          'data: {"type":"done"}',
        ]),
      )

      const provider = new HttpChatProvider({ baseUrl: 'http://localhost:3000' })
      const onEvent = vi.fn()

      await provider.sendMessage('Hi', defaultConfig, onEvent)

      expect(mockFetch).toHaveBeenCalledWith(
        'http://localhost:3000/api/chat',
        expect.objectContaining({
          method: 'POST',
          headers: expect.objectContaining({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({ message: 'Hi', model: 'test-model' }),
        }),
      )
    })

    it('forwards per-send intent flags in the body (suppressUserMessage/automatic/userInitiated/viaDictation)', async () => {
      mockFetch.mockResolvedValue(createMockStreamResponse(['data: {"type":"done"}']))

      const provider = new HttpChatProvider({ baseUrl: 'http://localhost:3000' })
      const onEvent = vi.fn()

      await provider.sendMessage(
        'add a login page',
        { ...defaultConfig, viaDictation: true },
        onEvent,
      )

      expect(mockFetch).toHaveBeenCalledWith(
        'http://localhost:3000/api/chat',
        expect.objectContaining({
          body: JSON.stringify({
            message: 'add a login page',
            model: 'test-model',
            viaDictation: true,
          }),
        }),
      )
    })

    it('should parse SSE stream events', async () => {
      mockFetch.mockResolvedValue(
        createMockStreamResponse([
          'data: {"type":"token","content":"Hello"}',
          'data: {"type":"token","content":" world"}',
          'data: {"type":"done"}',
        ]),
      )

      const provider = new HttpChatProvider()
      const onEvent = vi.fn()

      await provider.sendMessage('Hi', defaultConfig, onEvent)

      expect(onEvent).toHaveBeenCalledTimes(3)
      expect(onEvent).toHaveBeenCalledWith({ type: 'token', content: 'Hello' })
      expect(onEvent).toHaveBeenCalledWith({ type: 'token', content: ' world' })
      expect(onEvent).toHaveBeenCalledWith({ type: 'done' })
    })

    it('should skip non-data lines', async () => {
      mockFetch.mockResolvedValue(
        createMockStreamResponse([
          ': comment',
          'event: heartbeat',
          'data: {"type":"token","content":"ok"}',
        ]),
      )

      const provider = new HttpChatProvider()
      const onEvent = vi.fn()

      await provider.sendMessage('Hi', defaultConfig, onEvent)

      expect(onEvent).toHaveBeenCalledTimes(1)
      expect(onEvent).toHaveBeenCalledWith({ type: 'token', content: 'ok' })
    })

    it('should skip malformed JSON in SSE data', async () => {
      mockFetch.mockResolvedValue(
        createMockStreamResponse(['data: not-json', 'data: {"type":"token","content":"valid"}']),
      )

      const provider = new HttpChatProvider()
      const onEvent = vi.fn()

      await provider.sendMessage('Hi', defaultConfig, onEvent)

      expect(onEvent).toHaveBeenCalledTimes(1)
      expect(onEvent).toHaveBeenCalledWith({ type: 'token', content: 'valid' })
    })

    it('should emit error event for non-ok response, forwarding the HTTP status', async () => {
      mockFetch.mockResolvedValue({
        ok: false,
        status: 503,
        statusText: 'Service Unavailable',
        text: vi.fn().mockResolvedValue('Server broke'),
        body: null,
      })

      const provider = new HttpChatProvider()
      const onEvent = vi.fn()

      await provider.sendMessage('Hi', defaultConfig, onEvent)

      // The status is forwarded so the client can distinguish a retryable 5XX
      // from a 4XX or a limit/quota gate and back off + auto-resume accordingly.
      const errorCall = onEvent.mock.calls.find(([e]) => e.type === 'error')?.[0]
      expect(errorCall).toMatchObject({
        type: 'error',
        status: 503,
        message: 'HTTP {{status}}: {{text}}',
      })
    })

    it('forwards a limit body’s billingAction and upgradeTier onto the error event', async () => {
      // A 402 the backend answers with both the rule that fired AND the remedy it
      // resolved. The client builds its call-to-action from `billingAction`, so
      // dropping it here is what makes an empty balance offer "Upgrade" instead of
      // "Add funds".
      mockFetch.mockResolvedValue({
        ok: false,
        status: 402,
        statusText: 'Payment Required',
        text: vi.fn().mockResolvedValue(
          JSON.stringify({
            error: 'Your usage balance is empty. Add funds in Billing to keep building.',
            limitType: 'usage_balance',
            billingAction: 'add_funds',
            upgradeTier: null,
          }),
        ),
        body: null,
      })

      const provider = new HttpChatProvider()
      const onEvent = vi.fn()

      await provider.sendMessage('Hi', defaultConfig, onEvent)

      const errorCall = onEvent.mock.calls.find(([e]) => e.type === 'error')?.[0]
      expect(errorCall).toMatchObject({
        type: 'error',
        status: 402,
        message: 'Your usage balance is empty. Add funds in Billing to keep building.',
        limitType: 'usage_balance',
        billingAction: 'add_funds',
      })
      // `null` is the backend saying "there is no higher tier" — distinct from
      // absent, so it must survive as null rather than collapse to undefined.
      expect(errorCall.upgradeTier).toBeNull()
    })

    it('leaves billingAction/upgradeTier undefined when the body omits them', async () => {
      mockFetch.mockResolvedValue({
        ok: false,
        status: 429,
        statusText: 'Too Many Requests',
        text: vi
          .fn()
          .mockResolvedValue(
            JSON.stringify({ error: 'Slow down', limitType: 'api_rate', requiresSignup: true }),
          ),
        body: null,
      })

      const provider = new HttpChatProvider()
      const onEvent = vi.fn()

      await provider.sendMessage('Hi', defaultConfig, onEvent)

      const errorCall = onEvent.mock.calls.find(([e]) => e.type === 'error')?.[0]
      expect(errorCall).toMatchObject({
        type: 'error',
        limitType: 'api_rate',
        requiresSignup: true,
      })
      expect(errorCall.billingAction).toBeUndefined()
      expect(errorCall.upgradeTier).toBeUndefined()
    })

    it('ignores a non-string billingAction rather than forwarding a bad shape', async () => {
      mockFetch.mockResolvedValue({
        ok: false,
        status: 402,
        statusText: 'Payment Required',
        text: vi.fn().mockResolvedValue(
          JSON.stringify({
            error: 'Nope',
            limitType: 'usage_balance',
            billingAction: 42,
            upgradeTier: 7,
          }),
        ),
        body: null,
      })

      const provider = new HttpChatProvider()
      const onEvent = vi.fn()

      await provider.sendMessage('Hi', defaultConfig, onEvent)

      const errorCall = onEvent.mock.calls.find(([e]) => e.type === 'error')?.[0]
      expect(errorCall.limitType).toBe('usage_balance')
      expect(errorCall.billingAction).toBeUndefined()
      expect(errorCall.upgradeTier).toBeUndefined()
    })

    it('should emit error when response has no body', async () => {
      mockFetch.mockResolvedValue({
        ok: true,
        status: 200,
        body: null,
      })

      const provider = new HttpChatProvider()
      const onEvent = vi.fn()

      await provider.sendMessage('Hi', defaultConfig, onEvent)

      expect(onEvent).toHaveBeenCalledWith({
        type: 'error',
        transport: true,
        message: 'No response body',
      })
    })

    it('should include custom headers from config', async () => {
      mockFetch.mockResolvedValue(createMockStreamResponse(['data: {"type":"done"}']))

      const provider = new HttpChatProvider({
        baseUrl: '',
        headers: { Authorization: 'Bearer token' },
      })
      const onEvent = vi.fn()

      await provider.sendMessage('Hi', defaultConfig, onEvent)

      expect(mockFetch).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          headers: expect.objectContaining({
            Authorization: 'Bearer token',
            'Content-Type': 'application/json',
          }),
        }),
      )
    })
  })

  describe('abort', () => {
    it('should abort the current request', async () => {
      let capturedSignal: AbortSignal | undefined
      mockFetch.mockImplementation((_url: string, opts: RequestInit) => {
        capturedSignal = opts.signal as AbortSignal
        return new Promise(() => {}) // never resolves
      })

      const provider = new HttpChatProvider()
      const onEvent = vi.fn()
      void provider.sendMessage('Hi', defaultConfig, onEvent)

      provider.abort()

      expect(capturedSignal?.aborted).toBe(true)
    })

    it('should be a no-op when no request is active', () => {
      const provider = new HttpChatProvider()
      expect(() => provider.abort()).not.toThrow()
    })
  })

  describe('sendSideMessage', () => {
    it('streams the response events (a team note: one complete message + done)', async () => {
      mockFetch.mockResolvedValue(
        createMockStreamResponse([
          'data: {"type":"message","message":{"id":"m1","role":"user","content":"hi team","timestamp":1}}',
          'data: {"type":"done"}',
        ]),
      )

      const provider = new HttpChatProvider({ baseUrl: 'http://localhost:3000' })
      const onEvent = vi.fn()

      await provider.sendSideMessage('/teamsay hi team', defaultConfig, onEvent)

      expect(mockFetch).toHaveBeenCalledWith(
        'http://localhost:3000/api/chat',
        expect.objectContaining({ method: 'POST' }),
      )
      expect(onEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'message',
          message: expect.objectContaining({ id: 'm1' }),
        }),
      )
      expect(onEvent).toHaveBeenCalledWith({ type: 'done' })
    })

    it('never aborts an in-flight sendMessage stream (independent lifecycle)', async () => {
      // The regression this guards: routing a /teamsay through sendMessage
      // during the sender's own streaming turn either queued it silently or —
      // had it been sent concurrently — aborted the live turn stream, because
      // sendMessage aborts any previous in-flight request. The side channel
      // must share NOTHING with the main stream's abort lifecycle.
      let mainSignal: AbortSignal | undefined
      mockFetch.mockImplementationOnce((_url: string, opts: RequestInit) => {
        mainSignal = opts.signal as AbortSignal
        return new Promise(() => {}) // the main turn stream, still running
      })
      mockFetch.mockResolvedValueOnce(createMockStreamResponse(['data: {"type":"done"}']))

      const provider = new HttpChatProvider()
      void provider.sendMessage('build the app', defaultConfig, vi.fn())

      await provider.sendSideMessage('/teamsay hi', defaultConfig, vi.fn())
      // The side-channel send completed while the main stream stays live.
      expect(mainSignal?.aborted).toBe(false)

      // And abort() still targets the MAIN stream, not a stale side handle.
      provider.abort()
      expect(mainSignal?.aborted).toBe(true)
    })
  })

  describe('clearHistory', () => {
    it('should send DELETE request', async () => {
      mockFetch.mockResolvedValue({ ok: true })

      const provider = new HttpChatProvider({ baseUrl: 'http://localhost:3000' })
      await provider.clearHistory(defaultConfig)

      expect(mockFetch).toHaveBeenCalledWith(
        'http://localhost:3000/api/chat',
        expect.objectContaining({
          method: 'DELETE',
        }),
      )
    })
  })

  describe('loadHistory', () => {
    it('should return normalized messages', async () => {
      mockFetch.mockResolvedValue({
        ok: true,
        json: vi.fn().mockResolvedValue({
          messages: [
            { id: 'msg-1', role: 'user', content: 'Hello', timestamp: 1000 },
            { role: 'assistant', content: 'Hi!' },
          ],
        }),
      })

      const provider = new HttpChatProvider({ baseUrl: 'http://localhost:3000' })
      const messages = await provider.loadHistory(defaultConfig)

      expect(messages).toHaveLength(2)
      expect(messages[0].id).toBe('msg-1')
      expect(messages[1].id).toBe('msg-1')
    })

    it('should assign default ids to messages without id', async () => {
      mockFetch.mockResolvedValue({
        ok: true,
        json: vi.fn().mockResolvedValue({
          messages: [
            { role: 'user', content: 'Hello' },
            { role: 'assistant', content: 'Hi!' },
          ],
        }),
      })

      const provider = new HttpChatProvider()
      const messages = await provider.loadHistory(defaultConfig)

      expect(messages[0].id).toBe('msg-0')
      expect(messages[1].id).toBe('msg-1')
    })

    it('carries back the persisted message-level flags (aborted/automatic/author/loopLimitReached)', async () => {
      mockFetch.mockResolvedValue({
        ok: true,
        json: vi.fn().mockResolvedValue({
          messages: [
            {
              id: 'a1',
              role: 'assistant',
              content: 'partial',
              timestamp: 1,
              aborted: true,
              loopLimitReached: 25,
            },
            {
              id: 'u1',
              role: 'user',
              content: 'auto-fix',
              timestamp: 2,
              automatic: true,
              viaDictation: true,
              author: { id: 'x', name: 'Ada', avatar: null },
            },
          ],
        }),
      })

      const provider = new HttpChatProvider()
      const messages = await provider.loadHistory(defaultConfig)

      // The reloaded transcript must NOT strip these (they drive the "stopped" badge, the
      // auto-sent style, the author identity, and the loop-limit recovery card).
      expect(messages[0].aborted).toBe(true)
      expect(messages[0].loopLimitReached).toBe(25)
      expect(messages[1].automatic).toBe(true)
      expect(messages[1].viaDictation).toBe(true)
      expect(messages[1].author).toEqual({ id: 'x', name: 'Ada', avatar: null })
    })

    it('carries back persisted card-messages with their cardEvent intact (live === stored)', async () => {
      // Inline transcript cards (model / mode / skills / custom) persist as role:'system'
      // messages carrying the raw CardEvent. loadHistory MUST pass cardEvent through so a
      // reloaded transcript renders the SAME cards the live stream did.
      mockFetch.mockResolvedValue({
        ok: true,
        json: vi.fn().mockResolvedValue({
          messages: [
            { id: 'u1', role: 'user', content: 'build it', timestamp: 1 },
            {
              id: 'card-model',
              role: 'system',
              content: '',
              timestamp: 2,
              cardEvent: { kind: 'model', model: 'deepseek-v4-flash', label: 'DeepSeek V4 Flash' },
            },
            {
              id: 'card-skills',
              role: 'system',
              content: '',
              timestamp: 3,
              cardEvent: { kind: 'skills', count: 5 },
            },
          ],
        }),
      })

      const provider = new HttpChatProvider()
      const messages = await provider.loadHistory(defaultConfig)

      expect(messages[1].role).toBe('system')
      expect(messages[1].cardEvent).toEqual({
        kind: 'model',
        model: 'deepseek-v4-flash',
        label: 'DeepSeek V4 Flash',
      })
      expect(messages[2].cardEvent).toEqual({ kind: 'skills', count: 5 })
      // An ordinary message carries no cardEvent.
      expect(messages[0].cardEvent).toBeUndefined()
    })

    it('rejects failed history reads without replacing the last authoritative metadata', async () => {
      mockFetch.mockResolvedValue({
        ok: false,
        status: 500,
      })

      const provider = new HttpChatProvider()
      provider.lastMeta = { userStoppedAt: 'stopped' }
      await expect(provider.loadHistory(defaultConfig)).rejects.toThrow('HTTP 500')
      expect(provider.lastMeta).toEqual({ userStoppedAt: 'stopped' })
    })

    it('should handle response with no messages key', async () => {
      mockFetch.mockResolvedValue({
        ok: true,
        json: vi.fn().mockResolvedValue({}),
      })

      const provider = new HttpChatProvider()
      const messages = await provider.loadHistory(defaultConfig)

      expect(messages).toEqual([])
    })
  })

  describe('loadHistory — generic server metadata (lastMeta, no baked-in app concepts)', () => {
    it('captures every extra top-level GET field into lastMeta without naming any of them', async () => {
      // The server may return app-specific top-level fields (an agent `mode`, a feature
      // flag, anything). This shared bond understands only `messages` + `streaming`; the
      // rest rides through generically — it hardcodes NO consumer concept (Anti-Pattern 14).
      mockFetch.mockResolvedValue({
        ok: true,
        json: vi.fn().mockResolvedValue({
          messages: [{ id: 'm1', role: 'user', content: 'hi', timestamp: 1 }],
          streaming: true,
          mode: 'plan',
          somethingAppSpecific: { nested: true },
        }),
      })

      const provider = new HttpChatProvider()
      await provider.loadHistory(defaultConfig)

      // `streaming` is the one non-message field the bond understands (transport-level).
      expect(provider.isServerStreaming).toBe(true)
      // Everything else — including the app's `mode` — is carried through verbatim, so a
      // consuming app (e.g. molecule.dev) restores its mode via `provider.lastMeta?.mode`.
      expect(provider.lastMeta).toEqual({ mode: 'plan', somethingAppSpecific: { nested: true } })
      // `messages` + `streaming` are NOT leaked into the generic bag.
      expect(provider.lastMeta).not.toHaveProperty('messages')
      expect(provider.lastMeta).not.toHaveProperty('streaming')
    })

    it('defaults lastMeta to an empty object and isServerStreaming to false when absent', async () => {
      mockFetch.mockResolvedValue({
        ok: true,
        json: vi.fn().mockResolvedValue({
          messages: [{ id: 'm1', role: 'user', content: 'hi', timestamp: 1 }],
        }),
      })

      const provider = new HttpChatProvider()
      await provider.loadHistory(defaultConfig)

      expect(provider.isServerStreaming).toBe(false)
      expect(provider.lastMeta).toEqual({})
    })

    it('round-trips app-specific message metadata (commitRecord) generically, un-named by the bond', async () => {
      // The bond does not enumerate `commitRecord` (or any app-specific message field) —
      // it passes persisted message metadata through verbatim, so it survives a reload.
      mockFetch.mockResolvedValue({
        ok: true,
        json: vi.fn().mockResolvedValue({
          messages: [
            {
              id: 'a1',
              role: 'assistant',
              content: 'done',
              timestamp: 1,
              commitRecord: { message: 'feat: x', files: ['a.ts'], hash: 'abc123' },
            },
          ],
        }),
      })

      const provider = new HttpChatProvider()
      const messages = await provider.loadHistory(defaultConfig)

      expect(messages[0].commitRecord).toEqual({
        message: 'feat: x',
        files: ['a.ts'],
        hash: 'abc123',
      })
    })
  })

  describe('createProvider', () => {
    it('should return an HttpChatProvider instance', () => {
      const provider = createProvider()
      expect(provider).toBeInstanceOf(HttpChatProvider)
    })

    it('should pass config through', () => {
      const provider = createProvider({ baseUrl: 'http://localhost:5000' })
      expect(provider).toBeInstanceOf(HttpChatProvider)
    })
  })
})

// Queue requests are independent from the live stream and use a stable id for
// the retry that races the server delivering the message.
describe('HTTP queued-message contract', () => {
  const fetchMock = vi.fn()
  const id = '8c04f58d-1708-4a0f-8f32-50c6a19d8d75'
  const config = { endpoint: '/projects/p/chat?conversationId=c', model: 'test', messageId: id }
  const ack = (queued = true) => ({
    ok: true,
    status: queued ? 202 : 200,
    json: async () => ({ message: { id, role: 'user', content: 'next', timestamp: 123, queued } }),
  })
  beforeEach(() => {
    fetchMock.mockReset()
    vi.stubGlobal('fetch', fetchMock)
  })
  afterEach(() => vi.unstubAllGlobals())

  it('uses the queue endpoint, auth headers, intent flags and explicit stable id', async () => {
    fetchMock.mockResolvedValue(ack())
    const onEvent = vi.fn()
    // 'YWJj' is base64 for 3 bytes, so the size matches the payload.
    const attachments: ChatAttachment[] = [
      { filename: 'logo.png', mediaType: 'image/png', data: 'YWJj', size: 3 },
    ]
    await new HttpChatProvider({
      baseUrl: 'https://example.test',
      headers: { Authorization: 'test' },
    }).queueMessage(
      'next',
      { ...config, viaDictation: true, userInitiated: true },
      onEvent,
      attachments,
      id,
    )
    const [url, request] = fetchMock.mock.calls[0]
    expect(url).toBe('https://example.test/projects/p/chat-queue?conversationId=c')
    expect(request.headers.Authorization).toBe('test')
    expect(JSON.parse(request.body)).toEqual({
      id,
      message: 'next',
      attachments,
      viaDictation: true,
      userInitiated: true,
    })
    expect(onEvent).toHaveBeenCalledWith({
      type: 'message',
      message: expect.objectContaining({ id, queued: true }),
    })
  })

  it('reports an already-delivered retry as delivered without inventing a second message', async () => {
    fetchMock.mockResolvedValue(ack(false))
    const onEvent = vi.fn()
    await new HttpChatProvider().queueMessage('next', config, onEvent)
    expect(onEvent).toHaveBeenCalledWith({
      type: 'message',
      message: expect.objectContaining({ id, queued: false }),
    })
  })

  it('rejects mismatched or missing acknowledgements', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({ message: { id: 'wrong', queued: true } }),
    })
    const onEvent = vi.fn()
    await expect(new HttpChatProvider().queueMessage('next', config, onEvent)).rejects.toThrow()
    expect(onEvent).not.toHaveBeenCalled()
  })

  it('leaves the live stream open while accepting, editing and deleting queued messages', async () => {
    let close!: () => void
    fetchMock
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        body: {
          getReader: () => ({
            read: () =>
              new Promise((resolve) => {
                close = () => resolve({ done: true })
              }),
            releaseLock: vi.fn(),
          }),
        },
      })
      .mockResolvedValue(ack())
    const provider = new HttpChatProvider()
    const running = provider.sendMessage('build', config, vi.fn())
    await vi.waitFor(() => expect(close).toBeTypeOf('function'))
    const liveSignal = fetchMock.mock.calls[0][1].signal as AbortSignal
    await provider.queueMessage('next', config, vi.fn())
    await provider.editQueuedMessage(id, 'edited', config)
    await provider.deleteQueuedMessage(id, config)
    expect(liveSignal.aborted).toBe(false)
    expect(fetchMock.mock.calls.slice(1).map((c) => c[1].method)).toEqual([
      'POST',
      'PATCH',
      'DELETE',
    ])
    expect(fetchMock.mock.calls.slice(1).every((c) => c[1].signal !== liveSignal)).toBe(true)
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).messageId).toBe(id)
    close()
    await running
  })

  it('routes immediate server commands through the independent side channel and returns their cards', async () => {
    fetchMock
      .mockResolvedValueOnce({ ok: true, json: async () => ({ sendImmediately: true }) })
      .mockResolvedValueOnce(
        createMockStreamResponse([
          'data: {"type":"card","id":"hooks-card","timestamp":123,"card":{"kind":"custom","name":"hooks","data":{}}}',
          '',
          'data: {"type":"done"}',
          '',
        ]),
      )
    const events = vi.fn()
    await new HttpChatProvider().queueMessage('/hooks', config, events)
    expect(fetchMock.mock.calls[1][0]).toBe('/projects/p/chat?conversationId=c')
    expect(JSON.parse(fetchMock.mock.calls[1][1].body).message).toBe('/hooks')
    expect(events).toHaveBeenCalledWith(expect.objectContaining({ type: 'card', id: 'hooks-card' }))
    expect(events).toHaveBeenCalledWith({
      type: 'message',
      message: expect.objectContaining({ id, queued: false, hidden: true }),
    })
  })

  it('surfaces edit/delivery conflicts rather than reporting success', async () => {
    fetchMock.mockResolvedValue({
      ok: false,
      status: 409,
      json: async () => ({ error: 'Message has already left the queue' }),
    })
    const provider = new HttpChatProvider()
    await expect(provider.editQueuedMessage(id, 'changed', config)).rejects.toThrow('already left')
    await expect(provider.deleteQueuedMessage(id, config)).rejects.toThrow('already left')
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })
})
