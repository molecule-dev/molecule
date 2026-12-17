import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { captureEndpoint, createTransport, encodeBody, rateLimitUntil } from '../transport.js'
import { ENDPOINT, stubFetch } from './helpers.js'

describe('captureEndpoint', () => {
  it('builds the capture URL for cloud, self-hosted and proxied hosts', () => {
    expect(captureEndpoint('https://us.i.posthog.com')).toBe(ENDPOINT)
    expect(captureEndpoint(' https://eu.i.posthog.com/ ')).toBe(
      'https://eu.i.posthog.com/capture/?compression=base64',
    )
    expect(captureEndpoint('https://example.com/posthog')).toBe(
      'https://example.com/posthog/capture/?compression=base64',
    )
    expect(captureEndpoint('http://localhost:8010')).toBe(
      'http://localhost:8010/capture/?compression=base64',
    )
    expect(captureEndpoint('/ingest/')).toBe('/ingest/capture/?compression=base64')
  })

  it('rejects hosts that are not usable', () => {
    for (const host of [
      'us.i.posthog.com',
      'ftp://example.com',
      '//cdn.example.com',
      '/',
      'https://' + 'user:pw' + '@example.com',
      'https://example.com/?x=1',
      'not a url',
    ]) {
      expect(captureEndpoint(host)).toBeNull()
    }
  })
})

describe('encodeBody', () => {
  it('base64-encodes the UTF-8 bytes of the JSON', () => {
    const json = JSON.stringify({ message: `caf${String.fromCodePoint(0xe9, 0x20, 0x1f600)}` })
    const encoded = encodeBody(json)
    expect(encoded).toMatch(/^[A-Za-z0-9+/]+=*$/)
    expect(Buffer.from(encoded, 'base64').toString('utf8')).toBe(json)
  })

  it('handles bodies larger than one encoding chunk', () => {
    const json = 'x'.repeat(100_000)
    expect(Buffer.from(encodeBody(json), 'base64').toString('utf8')).toBe(json)
  })
})

describe('rateLimitUntil', () => {
  const now = 1_000_000
  const headers = (values: Record<string, string>): Headers => new Headers(values)

  it('returns 0 for any status but 429', () => {
    expect(rateLimitUntil(headers({ 'Retry-After': '30' }), 200, now)).toBe(0)
    expect(rateLimitUntil(headers({}), 503, now)).toBe(0)
  })

  it('uses Retry-After seconds or an HTTP date on a 429, defaulting to 60 s', () => {
    expect(rateLimitUntil(headers({ 'Retry-After': '30' }), 429, now)).toBe(now + 30_000)
    const date = new Date(now + 90_000).toUTCString()
    expect(rateLimitUntil(headers({ 'Retry-After': date }), 429, now)).toBe(now + 90_000)
    expect(rateLimitUntil(headers({}), 429, now)).toBe(now + 60_000)
    expect(rateLimitUntil(headers({ 'Retry-After': 'soon' }), 429, now)).toBe(now + 60_000)
  })
})

describe('createTransport', () => {
  let warn: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  it('POSTs the body with keepalive, strict-origin referrer and no custom headers', async () => {
    const fetchMock = stubFetch()
    const transport = createTransport(ENDPOINT, 'https://us.i.posthog.com')

    expect(transport.send('Ym9keQ==')).toBe(true)
    await transport.flush()

    expect(fetchMock).toHaveBeenCalledWith(ENDPOINT, {
      method: 'POST',
      body: 'Ym9keQ==',
      keepalive: true,
      referrerPolicy: 'strict-origin',
    })
  })

  it('drops keepalive for requests beyond the in-flight keepalive byte budget', async () => {
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const fetchMock = vi.fn(async (_input: string, _init: RequestInit) => {
      await gate
      return new Response('{}', { status: 200 })
    })
    vi.stubGlobal('fetch', fetchMock)
    const transport = createTransport(ENDPOINT, 'host')

    transport.send('a'.repeat(50_000))
    transport.send('b'.repeat(20_000))
    expect(fetchMock.mock.calls[0][1].keepalive).toBe(true)
    expect(fetchMock.mock.calls[1][1].keepalive).toBe(false)

    release()
    await transport.flush()
    transport.send('c'.repeat(20_000))
    expect(fetchMock.mock.calls[2][1].keepalive).toBe(true)
    await transport.flush()
  })

  it('falls back to navigator.sendBeacon when fetch is unavailable', () => {
    vi.stubGlobal('fetch', undefined)
    const sendBeacon = vi.fn(() => true)
    vi.stubGlobal('navigator', { sendBeacon })

    expect(createTransport(ENDPOINT, 'host').send('Ym9keQ==')).toBe(true)
    expect(sendBeacon).toHaveBeenCalledWith(ENDPOINT, 'Ym9keQ==')
  })

  it('falls back to sendBeacon when fetch throws synchronously', () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => {
        throw new TypeError('Illegal invocation')
      }),
    )
    const sendBeacon = vi.fn(() => false)
    vi.stubGlobal('navigator', { sendBeacon })

    expect(createTransport(ENDPOINT, 'host').send('body')).toBe(false)
    expect(sendBeacon).toHaveBeenCalledTimes(1)
  })

  it('reports false when neither fetch nor sendBeacon exists', () => {
    vi.stubGlobal('fetch', undefined)
    vi.stubGlobal('navigator', undefined)
    expect(createTransport(ENDPOINT, 'host').send('body')).toBe(false)
  })

  it('swallows network failures and warns once naming the host', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('Failed to fetch')
      }),
    )
    const transport = createTransport(ENDPOINT, 'https://us.i.posthog.com')

    expect(transport.send('one')).toBe(true)
    expect(transport.send('two')).toBe(true)
    await expect(transport.flush()).resolves.toBe(true)

    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0][0])).toContain('https://us.i.posthog.com')
    expect(String(warn.mock.calls[0][0])).toContain('Failed to fetch')
  })

  it('warns once when PostHog rejects an event with a 4xx', async () => {
    stubFetch(401)
    const transport = createTransport(ENDPOINT, 'host')
    transport.send('one')
    transport.send('two')
    await transport.flush()

    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0][0])).toContain('HTTP 401')
    expect(String(warn.mock.calls[0][0])).toContain('VITE_POSTHOG_KEY')
  })

  it('does not warn for server errors', async () => {
    stubFetch(503)
    const transport = createTransport(ENDPOINT, 'host')
    transport.send('one')
    await transport.flush()
    expect(warn).not.toHaveBeenCalled()
  })

  it('pauses sending after a 429 until Retry-After passes', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(1_000_000)
    const fetchMock = stubFetch(429, { 'Retry-After': '10' })
    const transport = createTransport(ENDPOINT, 'host')

    expect(transport.send('one')).toBe(true)
    await transport.flush()
    expect(transport.isRateLimited()).toBe(true)
    expect(transport.send('two')).toBe(false)
    expect(fetchMock).toHaveBeenCalledTimes(1)

    vi.setSystemTime(1_000_000 + 10_001)
    expect(transport.isRateLimited()).toBe(false)
    expect(transport.send('three')).toBe(true)
    await transport.flush()
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(warn).not.toHaveBeenCalled()
  })

  it('ignores a malformed response without rejecting', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ status: 200 })),
    )
    const transport = createTransport(ENDPOINT, 'host')
    transport.send('one')
    await expect(transport.flush()).resolves.toBe(true)
  })

  describe('flush', () => {
    it('resolves true immediately with nothing in flight', async () => {
      await expect(createTransport(ENDPOINT, 'host').flush(0)).resolves.toBe(true)
    })

    it('resolves false when requests outlive the timeout, true once they settle', async () => {
      let release: () => void = () => {}
      const gate = new Promise<void>((resolve) => {
        release = resolve
      })
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => {
          await gate
          return new Response('{}', { status: 200 })
        }),
      )
      const transport = createTransport(ENDPOINT, 'host')
      transport.send('slow')

      await expect(transport.flush(10)).resolves.toBe(false)
      release()
      await expect(transport.flush(1_000)).resolves.toBe(true)
    })
  })
})
