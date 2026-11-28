import { afterEach, expect, it, vi } from 'vitest'

import * as streaming from '@molecule/app-http/streaming'

import { HttpImageGeneratorProvider } from '../provider.js'

vi.mock('@molecule/app-http/streaming', async (importOriginal) => ({
  ...(await importOriginal<typeof streaming>()),
  fetchStream: vi.fn(),
}))

afterEach(() => {
  vi.resetAllMocks()
  vi.unstubAllGlobals()
})

it('streams images with Unicode prompts when device fetch has no stream body', async () => {
  const headers = { 'Content-Type': 'text/event-stream' }
  const bufferedFetch = vi.fn().mockResolvedValue({
    ok: true,
    body: undefined,
    headers: new Headers(headers),
  })
  vi.stubGlobal('fetch', bufferedFetch)
  const image = {
    id: 'result',
    url: 'https://example.test/image',
    prompt: 'こんにちは 🌱',
    width: 512,
    height: 512,
    createdAt: 0,
  }
  const event = { type: 'image', image }
  const bytes = new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`)
  const at = bytes.indexOf(0xf0) + 2
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes.slice(0, at))
      controller.enqueue(bytes.slice(at))
      controller.close()
    },
  })
  vi.mocked(streaming.fetchStream).mockResolvedValue(new Response(body, { headers }))

  const provider = new HttpImageGeneratorProvider({ baseUrl: 'https://example.test' })
  const onEvent = vi.fn()
  await expect(
    provider.generate({ prompt: image.prompt }, { endpoint: '/images' }, onEvent),
  ).resolves.toEqual([image])
  expect(onEvent).toHaveBeenCalledExactlyOnceWith(event)
  expect(bufferedFetch).not.toHaveBeenCalled()
})
