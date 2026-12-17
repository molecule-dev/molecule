import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { createTransport, rateLimitUntil } from '../transport.js'
import { ENDPOINT, stubFetch } from './helpers.js'

const headers = (values: Record<string, string>): Headers => new Headers(values)

describe('rateLimitUntil', () => {
  const now = 1_000_000

  it('returns 0 for a normal response', () => {
    expect(rateLimitUntil(headers({}), 200, now)).toBe(0)
  })

  it('uses Retry-After seconds or an HTTP date on a 429, defaulting to 60 s', () => {
    expect(rateLimitUntil(headers({ 'Retry-After': '30' }), 429, now)).toBe(now + 30_000)
    const date = new Date(now + 90_000).toUTCString()
    // HTTP dates have 1 s resolution.
    expect(rateLimitUntil(headers({ 'Retry-After': date }), 429, now)).toBe(now + 90_000)
    expect(rateLimitUntil(headers({}), 429, now)).toBe(now + 60_000)
    expect(rateLimitUntil(headers({ 'Retry-After': 'soon' }), 429, now)).toBe(now + 60_000)
  })

  it('applies X-Sentry-Rate-Limits groups for error/default/all categories only', () => {
    expect(
      rateLimitUntil(
        headers({ 'X-Sentry-Rate-Limits': '120:transaction:key, 30:error;default:organization' }),
        200,
        now,
      ),
    ).toBe(now + 30_000)
    expect(rateLimitUntil(headers({ 'X-Sentry-Rate-Limits': '45::organization' }), 429, now)).toBe(
      now + 45_000,
    )
    expect(
      rateLimitUntil(headers({ 'X-Sentry-Rate-Limits': '45:transaction:key' }), 200, now),
    ).toBe(0)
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
    const transport = createTransport(ENDPOINT, 'o42.ingest.sentry.io')

    expect(transport.send('body-1')).toBe(true)
    await transport.flush()

    expect(fetchMock).toHaveBeenCalledWith(ENDPOINT, {
      method: 'POST',
      body: 'body-1',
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
    // The budget is returned once requests settle.
    transport.send('c'.repeat(20_000))
    expect(fetchMock.mock.calls[2][1].keepalive).toBe(true)
    await transport.flush()
  })

  it('falls back to navigator.sendBeacon when fetch is unavailable', () => {
    vi.stubGlobal('fetch', undefined)
    const sendBeacon = vi.fn(() => true)
    vi.stubGlobal('navigator', { sendBeacon })
    const transport = createTransport(ENDPOINT, 'host')

    expect(transport.send('body')).toBe(true)
    expect(sendBeacon).toHaveBeenCalledWith(ENDPOINT, 'body')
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
    const transport = createTransport(ENDPOINT, 'host')

    expect(transport.send('body')).toBe(false)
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
    const transport = createTransport(ENDPOINT, 'o42.ingest.sentry.io')

    expect(transport.send('one')).toBe(true)
    expect(transport.send('two')).toBe(true)
    await expect(transport.flush()).resolves.toBe(true)

    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0][0])).toContain('o42.ingest.sentry.io')
    expect(String(warn.mock.calls[0][0])).toContain('Failed to fetch')
  })

  it('warns once when Sentry rejects an event with a 4xx', async () => {
    stubFetch(403)
    const transport = createTransport(ENDPOINT, 'host')
    transport.send('one')
    transport.send('two')
    await transport.flush()

    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0][0])).toContain('HTTP 403')
    expect(String(warn.mock.calls[0][0])).toContain('VITE_SENTRY_DSN')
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
