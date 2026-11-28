import { afterEach, expect, it, vi } from 'vitest'

import type { StreamingFetch } from '../streaming.js'
import { decodeStreamingBody, fetchStream } from '../streaming.native.js'

const { expoFetch } = vi.hoisted(() => ({ expoFetch: vi.fn<StreamingFetch>() }))
vi.mock('expo/fetch.js', () => ({ fetch: expoFetch }))

afterEach(() => {
  vi.unstubAllGlobals()
})

it('reads Expo fetch bytes as UTF-8 before the response closes', async () => {
  const url = 'https://example.test/events'
  const signal = new AbortController().signal
  const browserFetch = vi.fn().mockResolvedValue({ body: undefined })
  vi.stubGlobal('fetch', browserFetch)

  const bytes = new TextEncoder().encode('a🌱')
  const stream = new TransformStream<Uint8Array, Uint8Array>()
  expoFetch.mockResolvedValue(new Response(stream.readable))

  const response = await fetchStream(url, { method: 'POST', body: '{}', signal })
  expect(expoFetch).toHaveBeenCalledWith(url, { method: 'POST', body: '{}', signal })
  expect(browserFetch).not.toHaveBeenCalled()
  if (!response.body) throw new Error('Expected a streaming response')

  const reader = decodeStreamingBody(response.body)
  const writer = stream.writable.getWriter()
  const first = reader.next()
  await writer.write(bytes.slice(0, 3))
  expect(await first).toEqual({ done: false, value: 'a' })
  const second = reader.next()
  await writer.write(bytes.slice(3))
  expect(await second).toEqual({ done: false, value: '🌱' })
  await writer.close()
  expect(await reader.next()).toMatchObject({ done: true })
  expect(stream.readable.locked).toBe(false)
})
