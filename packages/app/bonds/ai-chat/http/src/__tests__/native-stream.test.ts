import { afterEach, expect, it, vi } from 'vitest'

import * as streaming from '@molecule/app-http/streaming'

import { HttpChatProvider } from '../provider.js'

vi.mock('@molecule/app-http/streaming', async (importOriginal) => ({
  ...(await importOriginal<typeof streaming>()),
  fetchStream: vi.fn(),
}))

afterEach(() => {
  vi.resetAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

it('reads the main and side-channel streams when device fetch has no stream body', async () => {
  const bufferedFetch = vi.fn().mockResolvedValue({ ok: true, body: undefined })
  vi.stubGlobal('fetch', bufferedFetch)
  const event = { type: 'text', content: 'こんにちは 🌱' }
  const bytes = new TextEncoder().encode(`id: cursor-1\ndata: ${JSON.stringify(event)}\n\n`)
  const at = bytes.indexOf(0xf0) + 2
  vi.mocked(streaming.fetchStream).mockImplementation(async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes.slice(0, at))
        controller.enqueue(bytes.slice(at))
        controller.close()
      },
    })
    return new Response(body)
  })

  const provider = new HttpChatProvider({ baseUrl: 'https://example.test' })
  const config = { endpoint: '/chat' }
  const main = vi.fn()
  const side = vi.fn()
  await provider.sendMessage('hello', config, main)
  await provider.sendSideMessage('hello', config, side)

  expect(main).toHaveBeenCalledExactlyOnceWith(event)
  expect(side).toHaveBeenCalledExactlyOnceWith(event)
  expect(provider.getLastEventId()).toBe('cursor-1')
  expect(bufferedFetch).not.toHaveBeenCalled()
})

it('sends a queue message with an ID when Web Crypto is unavailable', async () => {
  vi.stubGlobal('crypto', undefined)
  const request = vi.fn<typeof fetch>(async (_url, init) => {
    if (typeof init?.body !== 'string') throw new Error('Expected a serialized queue message')
    const { id, message: content } = JSON.parse(init.body)
    return Response.json({ message: { id, content, role: 'user', timestamp: 0, queued: true } })
  })
  vi.stubGlobal('fetch', request)

  const onEvent = vi.fn()
  await expect(
    new HttpChatProvider({ baseUrl: 'https://example.test' }).queueMessage(
      'hello',
      { endpoint: '/chat' },
      onEvent,
    ),
  ).resolves.toBeUndefined()
  const init = request.mock.calls[0]?.[1]
  expect(typeof init?.body === 'string' && JSON.parse(init.body)).toEqual({
    id: expect.stringMatching(/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/),
    message: 'hello',
  })
  expect(onEvent).toHaveBeenCalledExactlyOnceWith({
    type: 'message',
    message: {
      id: expect.any(String),
      content: 'hello',
      role: 'user',
      timestamp: 0,
      queued: true,
    },
  })
})

it('aborts a pending device queue request at its deadline', async () => {
  vi.useFakeTimers()
  vi.stubGlobal('AbortSignal', class {})
  const request = vi.fn<typeof fetch>(
    (_url, init) =>
      new Promise((_resolve, reject) =>
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted by timeout'))),
      ),
  )
  vi.stubGlobal('fetch', request)

  const pending = new HttpChatProvider({ baseUrl: 'https://example.test' }).queueMessage(
    'hello',
    { endpoint: '/chat', messageId: 'stable-message' },
    vi.fn(),
  )
  const failure = pending.then(
    () => undefined,
    (error: unknown) => error,
  )
  await vi.advanceTimersByTimeAsync(20_000)

  expect(await failure).toEqual(new Error('aborted by timeout'))
  expect(request.mock.calls[0]?.[1]?.signal?.aborted).toBe(true)
  expect(vi.getTimerCount()).toBe(0)
})
