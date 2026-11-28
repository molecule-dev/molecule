import { afterEach, expect, it, vi } from 'vitest'

import * as streaming from '@molecule/app-http/streaming'

import { DefaultAssistantProvider } from '../provider.js'

vi.mock('@molecule/app-http/streaming', async (importOriginal) => ({
  ...(await importOriginal<typeof streaming>()),
  fetchStream: vi.fn(),
}))

afterEach(() => {
  vi.resetAllMocks()
  vi.unstubAllGlobals()
})

it('keeps streamed Unicode on a device whose global fetch buffers the response', async () => {
  const bufferedFetch = vi.fn().mockResolvedValue({ ok: true, body: undefined })
  vi.stubGlobal('fetch', bufferedFetch)
  const event = { type: 'text', content: 'こんにちは 🌱' }
  const text = `data: ${JSON.stringify(event)}\n\n`
  const bytes = new TextEncoder().encode(text)
  const at = bytes.indexOf(0xf0) + 2
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes.slice(0, at))
      controller.enqueue(bytes.slice(at))
      controller.close()
    },
  })
  vi.mocked(streaming.fetchStream).mockResolvedValue(new Response(body))

  const provider = new DefaultAssistantProvider({ baseUrl: 'https://example.test' })
  const onEvent = vi.fn()
  await provider.sendMessage('hello', { endpoint: '/assistant' }, onEvent)

  expect(onEvent).toHaveBeenCalledExactlyOnceWith(event)
  expect(provider.getState().messages[1].content).toBe(event.content)
  expect(bufferedFetch).not.toHaveBeenCalled()
})

it('marks an interrupted device request aborted when DOMException is unavailable', async () => {
  const fail = (_url: string, init?: { signal?: AbortSignal }): Promise<Response> =>
    new Promise((_resolve, reject) =>
      init?.signal?.addEventListener('abort', () =>
        reject(new Error('The operation was aborted.')),
      ),
    )
  vi.stubGlobal('DOMException', undefined)
  vi.stubGlobal('fetch', fail)
  vi.mocked(streaming.fetchStream).mockImplementation(fail)

  const provider = new DefaultAssistantProvider({ baseUrl: 'https://example.test' })
  const onEvent = vi.fn()
  const pending = provider.sendMessage('hello', { endpoint: '/assistant' }, onEvent)
  provider.abort()
  await expect(pending).resolves.toBeUndefined()
  expect(provider.getState()).toMatchObject({
    isLoading: false,
    error: null,
    messages: [{ content: 'hello' }, { aborted: true, isStreaming: false }],
  })
  expect(onEvent).not.toHaveBeenCalled()
})

it('keeps the replacement request active when an earlier Expo request rejects on abort', async () => {
  const requests: Array<{ signal: AbortSignal; reject: (error: Error) => void }> = []
  const hang = (_url: unknown, init?: { signal?: AbortSignal | null }): Promise<Response> =>
    new Promise((_resolve, reject) => {
      const signal = init?.signal
      if (!signal) throw new Error('Expected an abort signal')
      requests.push({ signal, reject })
      signal.addEventListener('abort', () => reject(new Error('The operation was aborted.')), {
        once: true,
      })
    })
  vi.stubGlobal('fetch', hang)
  vi.mocked(streaming.fetchStream).mockImplementation(hang)

  const provider = new DefaultAssistantProvider({ baseUrl: 'https://example.test' })
  const config = { endpoint: '/assistant' }
  const first = provider.sendMessage('first', config, vi.fn())
  const second = provider.sendMessage('second', config, vi.fn())
  try {
    await first
    expect(provider.getState()).toMatchObject({
      isLoading: true,
      messages: [
        { content: 'first' },
        { aborted: true },
        { content: 'second' },
        { isStreaming: true },
      ],
    })
    provider.abort()
    expect(requests[1]?.signal.aborted).toBe(true)
    await second
    expect(provider.getState().messages[3].aborted).toBe(true)
  } finally {
    for (const request of requests) request.reject(new Error('Test fixture finished'))
    await Promise.allSettled([first, second])
  }
})
