import { readFileSync } from 'node:fs'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { createProvider, MAX_BREADCRUMBS, SDK_NAME, SDK_VERSION } from '../provider.js'
import { DSN, ENDPOINT, sentEnvelope, stubFetch, withSecret } from './helpers.js'

describe('createProvider', () => {
  let warn: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  describe('configuration', () => {
    it.each([
      ['missing', undefined],
      ['empty', ''],
      ['blank', '   '],
    ])('returns a warning no-op provider when the DSN is %s', async (_label, dsn) => {
      const fetchMock = stubFetch()
      const provider = createProvider({ dsn })

      expect(warn).toHaveBeenCalledTimes(1)
      expect(String(warn.mock.calls[0][0])).toContain('VITE_SENTRY_DSN')
      expect(provider.captureException(new Error('x'))).toBeUndefined()
      expect(provider.captureMessage('x')).toBeUndefined()
      expect(() => provider.addBreadcrumb?.({ message: 'x' })).not.toThrow()
      expect(() => provider.setUser?.({ id: 'u' })).not.toThrow()
      expect(() => provider.setTag?.('a', 'b')).not.toThrow()
      expect(() => provider.installGlobalHandlers?.()()).not.toThrow()
      await expect(provider.flush?.()).resolves.toBe(true)
      expect(fetchMock).not.toHaveBeenCalled()
    })

    it('returns a warning no-op provider for an invalid DSN', () => {
      const fetchMock = stubFetch()
      const provider = createProvider({ dsn: 'https://sentry.io/not-a-dsn' })
      expect(String(warn.mock.calls[0][0])).toContain('not valid')
      expect(provider.captureException(new Error('x'))).toBeUndefined()
      expect(fetchMock).not.toHaveBeenCalled()
    })

    it('warns about a legacy secret key and never sends it', async () => {
      const fetchMock = stubFetch()
      const provider = createProvider({ dsn: withSecret(DSN) })
      expect(String(warn.mock.calls[0][0])).toContain('secret key')

      provider.captureMessage('hello')
      await provider.flush?.()
      expect(fetchMock.mock.calls[0][0]).toBe(ENDPOINT)
      expect(JSON.stringify(fetchMock.mock.calls)).not.toContain('shh')
    })

    it('reports an SDK version that matches package.json', () => {
      const pkg = JSON.parse(
        readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
      ) as { version: string }
      expect(SDK_VERSION).toBe(pkg.version)
    })
  })

  describe('captureException', () => {
    it('posts a Sentry envelope for the error to the DSN endpoint', async () => {
      const fetchMock = stubFetch()
      const provider = createProvider({ dsn: DSN, release: 'web@1.2.3', environment: 'staging' })

      const eventId = provider.captureException(new TypeError('bad id'), {
        tags: { feature: 'checkout' },
        extra: { orderId: 'o-1' },
        user: { id: 'u-1' },
        route: '/orders/:id',
        componentStack: '\n    at Checkout',
      })
      await provider.flush?.()

      expect(eventId).toMatch(/^[0-9a-f]{32}$/)
      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(fetchMock.mock.calls[0][0]).toBe(ENDPOINT)

      const { header, itemHeader, event } = sentEnvelope(fetchMock)
      expect(header.event_id).toBe(eventId)
      expect(header.sdk).toEqual({ name: SDK_NAME, version: SDK_VERSION })
      expect(itemHeader).toEqual({ type: 'event' })
      expect(event).toMatchObject({
        event_id: eventId,
        platform: 'javascript',
        level: 'error',
        release: 'web@1.2.3',
        environment: 'staging',
        tags: { feature: 'checkout' },
        extra: { orderId: 'o-1' },
        user: { id: 'u-1' },
        transaction: '/orders/:id',
        contexts: { react: { componentStack: '\n    at Checkout' } },
      })
      const exception = event.exception?.values[0]
      expect(exception?.type).toBe('TypeError')
      expect(exception?.value).toBe('bad id')
      expect(exception?.mechanism).toEqual({ type: 'generic', handled: true })
      expect(exception?.stacktrace?.frames.length).toBeGreaterThan(0)
      expect(typeof event.timestamp).toBe('number')
      expect(Math.abs(event.timestamp * 1000 - Date.now())).toBeLessThan(5_000)
    })

    it('reports the error carried by an ErrorEvent passed directly', async () => {
      const fetchMock = stubFetch()
      const provider = createProvider({ dsn: DSN })
      const errorEvent = Object.assign(new Event('error'), { error: new RangeError('too far') })

      provider.captureException(errorEvent)
      await provider.flush?.()
      expect(sentEnvelope(fetchMock).event.exception?.values[0]).toMatchObject({
        type: 'RangeError',
        value: 'too far',
      })
    })

    it('scrubs credentials from the error message and context', async () => {
      const fetchMock = stubFetch()
      const provider = createProvider({ dsn: DSN })

      provider.captureException(new Error('GET /me?token=leak1 failed: Bearer leak2'), {
        extra: { password: 'leak3', headers: { cookie: 'leak4' } },
        tags: { apiKey: 'leak5' },
      })
      await provider.flush?.()

      const body = String(fetchMock.mock.calls[0][1].body)
      for (const leak of ['leak1', 'leak2', 'leak3', 'leak4', 'leak5']) {
        expect(body).not.toContain(leak)
      }
      expect(body).toContain('[REDACTED]')
    })
  })

  describe('captureMessage', () => {
    it('sends the message with level info by default', async () => {
      const fetchMock = stubFetch()
      const provider = createProvider({ dsn: DSN })

      provider.captureMessage('queue backing up')
      provider.captureMessage('disk almost full', 'warning')
      provider.captureMessage('bogus level', 'loud' as never)
      await provider.flush?.()

      expect(sentEnvelope(fetchMock, 0).event).toMatchObject({
        message: 'queue backing up',
        level: 'info',
      })
      expect(sentEnvelope(fetchMock, 1).event.level).toBe('warning')
      expect(sentEnvelope(fetchMock, 2).event.level).toBe('info')
      expect(sentEnvelope(fetchMock, 0).event.exception).toBeUndefined()
    })
  })

  describe('scope: breadcrumbs, user and tags', () => {
    it('keeps only the newest 50 breadcrumbs, oldest first, with timestamps in seconds', async () => {
      const fetchMock = stubFetch()
      const provider = createProvider({ dsn: DSN })

      for (let index = 1; index <= 60; index++) {
        provider.addBreadcrumb?.({ message: `step ${index}`, timestamp: index * 1000 })
      }
      provider.captureMessage('after many steps')
      await provider.flush?.()

      const crumbs = sentEnvelope(fetchMock).event.breadcrumbs ?? []
      expect(crumbs).toHaveLength(MAX_BREADCRUMBS)
      expect(crumbs[0]).toEqual({ message: 'step 11', timestamp: 11, level: 'info' })
      expect(crumbs[MAX_BREADCRUMBS - 1].message).toBe('step 60')
    })

    it('honours a smaller maxBreadcrumbs and clamps larger or invalid ones', async () => {
      const fetchMock = stubFetch()
      const small = createProvider({ dsn: DSN, maxBreadcrumbs: 2 })
      const none = createProvider({ dsn: DSN, maxBreadcrumbs: 0 })
      const huge = createProvider({ dsn: DSN, maxBreadcrumbs: 1_000 })
      for (const provider of [small, none, huge]) {
        for (let index = 1; index <= 70; index++) provider.addBreadcrumb?.({ message: `${index}` })
        provider.captureMessage(`report ${fetchMock.mock.calls.length}`)
      }
      await small.flush?.()

      expect(sentEnvelope(fetchMock, 0).event.breadcrumbs?.map((crumb) => crumb.message)).toEqual([
        '69',
        '70',
      ])
      expect(sentEnvelope(fetchMock, 1).event.breadcrumbs).toBeUndefined()
      expect(sentEnvelope(fetchMock, 2).event.breadcrumbs).toHaveLength(MAX_BREADCRUMBS)
    })

    it('stores breadcrumbs scrubbed and detached from later mutation', async () => {
      const fetchMock = stubFetch()
      const provider = createProvider({ dsn: DSN })
      const data: Record<string, unknown> = { url: '/api?apiKey=leak', status: 500 }

      provider.addBreadcrumb?.({ category: 'http', data, level: 'error' })
      data.status = 200
      provider.captureMessage('after request')
      await provider.flush?.()

      expect(sentEnvelope(fetchMock).event.breadcrumbs?.[0]).toMatchObject({
        category: 'http',
        level: 'error',
        data: { url: '/api?apiKey=[REDACTED]', status: 500 },
      })
    })

    it('attaches the scope user and tags, lets context override them, and clears the user', async () => {
      const fetchMock = stubFetch()
      const provider = createProvider({ dsn: DSN, tags: { app: 'web' } })

      provider.setUser?.({ id: 'u-1', email: 'ada@example.com' })
      provider.setTag?.('plan', 'pro')
      provider.captureMessage('first', 'info', {
        user: { username: 'ada' },
        tags: { plan: 'team' },
      })
      provider.setUser?.(null)
      provider.captureMessage('second')
      await provider.flush?.()

      expect(sentEnvelope(fetchMock, 0).event).toMatchObject({
        user: { id: 'u-1', email: 'ada@example.com', username: 'ada' },
        tags: { app: 'web', plan: 'team' },
      })
      expect(sentEnvelope(fetchMock, 1).event.user).toBeUndefined()
      expect(sentEnvelope(fetchMock, 1).event.tags).toEqual({ app: 'web', plan: 'pro' })
    })
  })

  describe('sampling', () => {
    it('sends nothing at sampleRate 0 and everything at 1', async () => {
      const fetchMock = stubFetch()
      const random = vi.spyOn(Math, 'random')
      const none = createProvider({ dsn: DSN, sampleRate: 0 })
      const all = createProvider({ dsn: DSN, sampleRate: 1 })

      expect(none.captureMessage('dropped')).toBeUndefined()
      expect(all.captureMessage('kept')).toMatch(/^[0-9a-f]{32}$/)
      await all.flush?.()
      expect(fetchMock).toHaveBeenCalledTimes(1)
      // Rate 1 never needs a random draw.
      expect(random).toHaveBeenCalledTimes(1)
    })

    it('keeps an event when Math.random() falls below the rate', () => {
      stubFetch()
      const random = vi.spyOn(Math, 'random')
      const provider = createProvider({ dsn: DSN, sampleRate: 0.25 })

      random.mockReturnValueOnce(0.1)
      expect(provider.captureMessage('kept')).toBeDefined()
      random.mockReturnValueOnce(0.25)
      expect(provider.captureMessage('dropped')).toBeUndefined()
    })

    it('warns about an out-of-range sampleRate and clamps it', () => {
      const fetchMock = stubFetch()
      createProvider({ dsn: DSN, sampleRate: 5 }).captureMessage('a')
      createProvider({ dsn: DSN, sampleRate: -1 }).captureMessage('b')
      createProvider({ dsn: DSN, sampleRate: Number.NaN }).captureMessage('c')

      expect(warn).toHaveBeenCalledTimes(3)
      expect(String(warn.mock.calls[0][0])).toContain('sampleRate')
      // 5 -> 1 (sent), -1 -> 0 (dropped), NaN -> 1 (sent)
      expect(fetchMock).toHaveBeenCalledTimes(2)
    })
  })

  describe('beforeSend', () => {
    it('can modify an event, and scrubbing still runs after it', async () => {
      const fetchMock = stubFetch()
      const provider = createProvider({
        dsn: DSN,
        beforeSend: (event) => ({
          ...event,
          tags: { ...event.tags, reviewed: true },
          extra: { password: 'added-by-hook' },
        }),
      })

      provider.captureMessage('hello')
      await provider.flush?.()

      const { event } = sentEnvelope(fetchMock)
      expect(event.tags).toEqual({ reviewed: true })
      expect(event.extra).toEqual({ password: '[REDACTED]' })
    })

    it('drops the event when it returns null or throws', () => {
      const fetchMock = stubFetch()
      const dropped = createProvider({ dsn: DSN, beforeSend: () => null })
      const broken = createProvider({
        dsn: DSN,
        beforeSend: () => {
          throw new Error('hook bug')
        },
      })

      expect(dropped.captureMessage('a')).toBeUndefined()
      expect(broken.captureMessage('b')).toBeUndefined()
      expect(broken.captureMessage('c')).toBeUndefined()
      expect(fetchMock).not.toHaveBeenCalled()
      expect(warn).toHaveBeenCalledTimes(1)
      expect(String(warn.mock.calls[0][0])).toContain('hook bug')
    })

    it('receives the unscrubbed event so it can make its own decisions', () => {
      stubFetch()
      const seen: unknown[] = []
      const provider = createProvider({
        dsn: DSN,
        beforeSend: (event) => {
          seen.push(event.extra)
          return event
        },
      })
      provider.captureMessage('x', 'info', { extra: { orderId: 'o-1' } })
      expect(seen).toEqual([{ orderId: 'o-1' }])
    })
  })

  describe('duplicates', () => {
    it('sends two identical consecutive events once, but not-consecutive repeats again', async () => {
      const fetchMock = stubFetch()
      const provider = createProvider({ dsn: DSN })
      const capture = (message: string): string | void =>
        provider.captureException(new Error(message))

      // Same source line, so both errors share a top frame.
      const ids = ['loop', 'loop', 'other', 'loop'].map((message) => capture(message))
      await provider.flush?.()

      expect(ids[1]).toBeUndefined()
      expect(fetchMock).toHaveBeenCalledTimes(3)
    })

    it('does not count a dropped (unsent) event as the previous one', () => {
      const fetchMock = stubFetch()
      const random = vi.spyOn(Math, 'random')
      const provider = createProvider({ dsn: DSN, sampleRate: 0.5 })

      random.mockReturnValueOnce(0.9)
      provider.captureMessage('same')
      random.mockReturnValueOnce(0.1)
      provider.captureMessage('same')
      expect(fetchMock).toHaveBeenCalledTimes(1)
    })
  })

  describe('never throws into app code', () => {
    it('swallows network failures without unhandled rejections', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => {
          throw new TypeError('Failed to fetch')
        }),
      )
      const provider = createProvider({ dsn: DSN })

      expect(() => provider.captureException(new Error('offline'))).not.toThrow()
      await expect(provider.flush?.()).resolves.toBe(true)
    })

    it('swallows a synchronously throwing fetch', () => {
      vi.stubGlobal(
        'fetch',
        vi.fn(() => {
          throw new Error('broken polyfill')
        }),
      )
      vi.stubGlobal('navigator', undefined)
      const provider = createProvider({ dsn: DSN })
      expect(provider.captureMessage('x')).toBeUndefined()
    })

    it('swallows hostile context and warns once', () => {
      stubFetch()
      const provider = createProvider({ dsn: DSN })
      const hostileTags = new Proxy(
        {},
        {
          ownKeys: () => {
            throw new Error('trap')
          },
        },
      )

      expect(provider.captureException(new Error('x'), { tags: hostileTags })).toBeUndefined()
      expect(provider.captureMessage('y', 'info', { tags: hostileTags })).toBeUndefined()
      expect(warn).toHaveBeenCalledTimes(1)
      expect(String(warn.mock.calls[0][0])).toContain('trap')
    })

    it('captures thrown non-Error values', async () => {
      const fetchMock = stubFetch()
      const provider = createProvider({ dsn: DSN })
      for (const value of ['text', 42, null, undefined, { code: 'E1' }, Symbol('s')]) {
        expect(() => provider.captureException(value)).not.toThrow()
      }
      await provider.flush?.()
      expect(fetchMock).toHaveBeenCalledTimes(6)
    })

    it('flush resolves within the timeout and never rejects', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn(() => new Promise<Response>(() => {})),
      )
      const provider = createProvider({ dsn: DSN })
      provider.captureMessage('hangs forever')
      await expect(provider.flush?.(5)).resolves.toBe(false)
    })
  })
})
