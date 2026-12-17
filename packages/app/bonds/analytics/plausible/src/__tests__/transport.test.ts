import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest'

import {
  PLAUSIBLE_DEFAULT_API_HOST,
  PLAUSIBLE_EVENT_PATH,
  PlausibleApiError,
  resolveEventEndpoint,
  sendEvent,
} from '../transport.js'
import type { PlausibleEventPayload } from '../types.js'
import { stubFetch } from './helpers.js'

const payload: PlausibleEventPayload = {
  n: 'pageview',
  u: 'https://app.example.com/',
  d: 'example.com',
  r: null,
}
const endpoint = 'https://plausible.io/api/event'

describe('resolveEventEndpoint', () => {
  it('defaults to Plausible Cloud', () => {
    expect(PLAUSIBLE_DEFAULT_API_HOST).toBe('https://plausible.io')
    expect(PLAUSIBLE_EVENT_PATH).toBe('/api/event')
    expect(resolveEventEndpoint()).toBe('https://plausible.io/api/event')
    expect(resolveEventEndpoint('')).toBe('https://plausible.io/api/event')
    expect(resolveEventEndpoint('   ')).toBe('https://plausible.io/api/event')
  })

  it('uses a custom origin and ignores trailing slashes', () => {
    expect(resolveEventEndpoint('https://stats.example.com')).toBe(
      'https://stats.example.com/api/event',
    )
    expect(resolveEventEndpoint(' https://stats.example.com/// ')).toBe(
      'https://stats.example.com/api/event',
    )
    expect(resolveEventEndpoint('http://localhost:8000')).toBe('http://localhost:8000/api/event')
  })

  it('adds https:// to a host written without a scheme', () => {
    expect(resolveEventEndpoint('stats.example.com')).toBe('https://stats.example.com/api/event')
    expect(resolveEventEndpoint('stats.example.com:8443/')).toBe(
      'https://stats.example.com:8443/api/event',
    )
  })

  it('keeps a same-origin path or a protocol-relative host', () => {
    expect(resolveEventEndpoint('/stats')).toBe('/stats/api/event')
    expect(resolveEventEndpoint('/stats/')).toBe('/stats/api/event')
    expect(resolveEventEndpoint('//stats.example.com')).toBe('//stats.example.com/api/event')
  })

  it('does not add the event path twice', () => {
    expect(resolveEventEndpoint('https://stats.example.com/api/event')).toBe(
      'https://stats.example.com/api/event',
    )
    expect(resolveEventEndpoint('https://stats.example.com/api/event/')).toBe(
      'https://stats.example.com/api/event',
    )
    expect(resolveEventEndpoint('/stats/api/event')).toBe('/stats/api/event')
    expect(resolveEventEndpoint('/api/event')).toBe('/api/event')
  })
})

describe('PlausibleApiError', () => {
  it('carries the status and the raw body', () => {
    const error = new PlausibleApiError(400, '{"errors":{"url":["is required"]}}\n')
    expect(error).toBeInstanceOf(Error)
    expect(error.name).toBe('PlausibleApiError')
    expect(error.status).toBe(400)
    expect(error.body).toBe('{"errors":{"url":["is required"]}}\n')
    expect(error.message).toBe('Plausible API error 400: {"errors":{"url":["is required"]}}')
  })

  it('says when there is no body and caps a long one', () => {
    expect(new PlausibleApiError(502, '  ').message).toBe(
      'Plausible API error 502: no response body',
    )
    expect(new PlausibleApiError(500, 'x'.repeat(500)).message).toBe(
      `Plausible API error 500: ${'x'.repeat(200)}`,
    )
  })
})

describe('sendEvent', () => {
  let fetchMock: Mock<typeof fetch>

  beforeEach(() => {
    vi.resetAllMocks()
    fetchMock = stubFetch()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('posts the JSON body as text/plain with keepalive, no cookies and no Referer', async () => {
    await sendEvent(endpoint, payload)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock).toHaveBeenCalledWith(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: JSON.stringify(payload),
      keepalive: true,
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
    })
  })

  it('resolves for any 2xx answer', async () => {
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }))
    await expect(sendEvent(endpoint, payload)).resolves.toBeUndefined()
  })

  it('throws PlausibleApiError with the status and body of a refused request', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response('{"errors":{"domain":["can\'t be blank"]}}', { status: 400 }),
    )
    const error: unknown = await sendEvent(endpoint, payload).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(PlausibleApiError)
    expect(error).toMatchObject({ status: 400, body: '{"errors":{"domain":["can\'t be blank"]}}' })
  })

  it('still throws PlausibleApiError when the refused body cannot be read', async () => {
    const broken = new ReadableStream({
      start(controller) {
        controller.error(new Error('stream broke'))
      },
    })
    fetchMock.mockResolvedValueOnce(new Response(broken, { status: 503 }))
    await expect(sendEvent(endpoint, payload)).rejects.toMatchObject({
      name: 'PlausibleApiError',
      status: 503,
      body: '',
      message: 'Plausible API error 503: no response body',
    })
  })

  it('lets a network failure reject with its own error', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    await expect(sendEvent(endpoint, payload)).rejects.toThrow(new TypeError('Failed to fetch'))
  })

  describe('beacon transport', () => {
    it('queues the request with sendBeacon and does not fetch', async () => {
      const sendBeacon = vi.fn<(url: string, data: string) => boolean>(() => true)
      vi.stubGlobal('navigator', { sendBeacon })
      await sendEvent(endpoint, payload, 'beacon')
      expect(sendBeacon).toHaveBeenCalledWith(endpoint, JSON.stringify(payload))
      expect(fetchMock).not.toHaveBeenCalled()
    })

    it('falls back to fetch when the browser refuses to queue it', async () => {
      const sendBeacon = vi.fn<(url: string, data: string) => boolean>(() => false)
      vi.stubGlobal('navigator', { sendBeacon })
      await sendEvent(endpoint, payload, 'beacon')
      expect(sendBeacon).toHaveBeenCalledTimes(1)
      expect(fetchMock).toHaveBeenCalledTimes(1)
    })

    it('falls back to fetch when sendBeacon throws', async () => {
      const sendBeacon = vi.fn<(url: string, data: string) => boolean>(() => {
        throw new TypeError('Illegal invocation')
      })
      vi.stubGlobal('navigator', { sendBeacon })
      await sendEvent(endpoint, payload, 'beacon')
      expect(fetchMock).toHaveBeenCalledTimes(1)
    })

    it('falls back to fetch when there is no sendBeacon or no navigator', async () => {
      vi.stubGlobal('navigator', {})
      await sendEvent(endpoint, payload, 'beacon')
      vi.stubGlobal('navigator', undefined)
      await sendEvent(endpoint, payload, 'beacon')
      expect(fetchMock).toHaveBeenCalledTimes(2)
    })

    it('does not use sendBeacon with the default fetch transport', async () => {
      const sendBeacon = vi.fn<(url: string, data: string) => boolean>(() => true)
      vi.stubGlobal('navigator', { sendBeacon })
      await sendEvent(endpoint, payload)
      expect(sendBeacon).not.toHaveBeenCalled()
      expect(fetchMock).toHaveBeenCalledTimes(1)
    })
  })
})
