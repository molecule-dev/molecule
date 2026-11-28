import { afterEach, expect, it, vi } from 'vitest'

import * as streaming from '@molecule/app-http/streaming'

import { DefaultCopilotProvider } from '../provider.js'

vi.mock('@molecule/app-http/streaming', async (importOriginal) => ({
  ...(await importOriginal<typeof streaming>()),
  fetchStream: vi.fn(),
}))

afterEach(() => {
  vi.resetAllMocks()
  vi.unstubAllGlobals()
})

it('streams Unicode suggestions when device fetch has no stream body', async () => {
  const bufferedFetch = vi.fn().mockResolvedValue({ ok: true, body: undefined })
  vi.stubGlobal('fetch', bufferedFetch)
  const event = { type: 'suggestion', suggestion: { id: 'completion', text: 'こんにちは 🌱' } }
  const bytes = new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`)
  const at = bytes.indexOf(0xf0) + 2
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes.slice(0, at))
      controller.enqueue(bytes.slice(at))
      controller.close()
    },
  })
  vi.mocked(streaming.fetchStream).mockResolvedValue(new Response(body))

  const provider = new DefaultCopilotProvider({ baseUrl: 'https://example.test' })
  const onEvent = vi.fn()
  await provider.getSuggestions({ prefix: 'hello', suffix: '' }, { endpoint: '/copilot' }, onEvent)

  expect(onEvent).toHaveBeenCalledExactlyOnceWith(event)
  expect(bufferedFetch).not.toHaveBeenCalled()
})
