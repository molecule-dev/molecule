import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  createProvider,
  DEFAULT_MAX_BREADCRUMBS,
  DEFAULT_MAX_EVENTS,
  describeThrown,
  MAX_BREADCRUMBS,
} from '../provider.js'
import type { ConsoleEvent } from '../types.js'

/** The single recorded event, failing the test when there is not exactly one. */
const onlyEvent = (events: ConsoleEvent[]): ConsoleEvent => {
  expect(events).toHaveLength(1)
  return events[0]
}

describe('console provider in memory mode', () => {
  let warn: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('records an exception with the thrown value unchanged and returns its id', () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(1_700_000_000_000)
    const error = new TypeError('x is undefined')
    const provider = createProvider({ mode: 'memory' })

    const eventId = provider.captureException(error)

    expect(eventId).toMatch(/^[0-9a-f]{32}$/)
    const event = onlyEvent(provider.getEvents())
    expect(event).toEqual({
      eventId,
      timestamp: 1_700_000_000_000,
      level: 'error',
      error,
      mechanism: { type: 'generic', handled: true },
      tags: {},
      extra: {},
      breadcrumbs: [],
    })
    expect(event.error).toBe(error)
    expect(warn).not.toHaveBeenCalled()
  })

  it('records thrown non-Error values, including undefined', () => {
    const provider = createProvider({ mode: 'memory' })
    provider.captureException('plain string')
    provider.captureException(undefined)

    const [first, second] = provider.getEvents()
    expect(first.error).toBe('plain string')
    expect('error' in second).toBe(true)
    expect(second.error).toBeUndefined()
  })

  it('records a message at the given level, defaulting unknown levels to info', () => {
    const provider = createProvider({ mode: 'memory' })
    provider.captureMessage('Payment retried', 'warning')
    provider.captureMessage('Cache warmed')
    provider.captureMessage('Odd level', 'loud' as never)

    expect(provider.getEvents().map((event) => [event.level, event.message])).toEqual([
      ['warning', 'Payment retried'],
      ['info', 'Cache warmed'],
      ['info', 'Odd level'],
    ])
    expect(provider.getEvents()[0]).not.toHaveProperty('error')
    expect(provider.getEvents()[0]).not.toHaveProperty('mechanism')
  })

  it('merges scope and per-capture context, the capture winning', () => {
    const provider = createProvider({
      mode: 'memory',
      tags: { app: 'web', feature: 'default' },
      extra: { build: 42 },
    })
    provider.setTag('region', 'eu')
    provider.setExtra('flags', ['beta'])
    provider.setUser({ id: 'u-1', email: 'ada@example.com' })

    provider.captureException(new Error('boom'), {
      tags: { feature: 'checkout' },
      extra: { orderId: 'o-9' },
      user: { username: 'ada' },
      route: '/orders/:id',
      componentStack: '\n    at Checkout',
    })

    const event = onlyEvent(provider.getEvents())
    expect(event.tags).toEqual({ app: 'web', feature: 'checkout', region: 'eu' })
    expect(event.extra).toEqual({ build: 42, flags: ['beta'], orderId: 'o-9' })
    expect(event.user).toEqual({ id: 'u-1', email: 'ada@example.com', username: 'ada' })
    expect(event.route).toBe('/orders/:id')
    expect(event.componentStack).toBe('\n    at Checkout')
  })

  it('removes an extra key set to undefined and clears the user with null', () => {
    const provider = createProvider({ mode: 'memory', extra: { keep: 1, drop: 2 } })
    provider.setExtra('drop', undefined)
    provider.setUser({ id: 'u-1' })
    provider.setUser(null)

    provider.captureMessage('after logout')

    const event = onlyEvent(provider.getEvents())
    expect(event.extra).toEqual({ keep: 1 })
    expect(event).not.toHaveProperty('user')
  })

  it('treats a __proto__ extra key as data, not a prototype change', () => {
    const provider = createProvider({ mode: 'memory' })
    provider.setExtra('__proto__', { polluted: true })
    provider.captureMessage('m')

    const { extra } = onlyEvent(provider.getEvents())
    expect(Object.getPrototypeOf(extra)).toBe(Object.prototype)
    expect(Object.prototype).not.toHaveProperty('polluted')
  })

  it('detaches recorded scope from later mutation and redacts credential-named keys', () => {
    const provider = createProvider({ mode: 'memory' })
    const extra: Record<string, unknown> = { cart: { items: 1 }, password: 'hunter2' }
    provider.captureException(new Error('x'), { extra })
    ;(extra.cart as { items: number }).items = 99

    const event = onlyEvent(provider.getEvents())
    expect(event.extra).toEqual({ cart: { items: 1 }, password: '[REDACTED]' })
  })

  describe('breadcrumbs', () => {
    it('attaches breadcrumbs oldest first with a default timestamp and level', () => {
      vi.useFakeTimers({ toFake: ['Date'] })
      vi.setSystemTime(5_000)
      const provider = createProvider({ mode: 'memory' })
      provider.addBreadcrumb({ category: 'ui.click', message: 'Checkout' })
      provider.addBreadcrumb({
        timestamp: 4_000,
        category: 'http',
        level: 'warning',
        data: { status: 500 },
      })
      provider.addBreadcrumb({ message: 'odd', level: 'loud' as never })

      provider.captureMessage('m')

      expect(onlyEvent(provider.getEvents()).breadcrumbs).toEqual([
        { timestamp: 5_000, level: 'info', category: 'ui.click', message: 'Checkout' },
        { timestamp: 4_000, level: 'warning', category: 'http', data: { status: 500 } },
        { timestamp: 5_000, level: 'info', message: 'odd' },
      ])
    })

    it('keeps only the newest maxBreadcrumbs', () => {
      const provider = createProvider({ mode: 'memory', maxBreadcrumbs: 3 })
      for (let index = 1; index <= 5; index++) provider.addBreadcrumb({ message: `step ${index}` })
      provider.captureMessage('m')

      expect(onlyEvent(provider.getEvents()).breadcrumbs.map((crumb) => crumb.message)).toEqual([
        'step 3',
        'step 4',
        'step 5',
      ])
    })

    it('clamps maxBreadcrumbs into range and keeps none at 0', () => {
      const none = createProvider({ mode: 'memory', maxBreadcrumbs: 0 })
      none.addBreadcrumb({ message: 'dropped' })
      none.captureMessage('m')
      expect(onlyEvent(none.getEvents()).breadcrumbs).toEqual([])

      const many = createProvider({ mode: 'memory', maxBreadcrumbs: 10_000 })
      for (let index = 0; index < MAX_BREADCRUMBS + 10; index++)
        many.addBreadcrumb({ message: 'x' })
      many.captureMessage('m')
      expect(onlyEvent(many.getEvents()).breadcrumbs).toHaveLength(MAX_BREADCRUMBS)

      const fallback = createProvider({ mode: 'memory', maxBreadcrumbs: Number.NaN })
      for (let index = 0; index < 60; index++) fallback.addBreadcrumb({ message: 'x' })
      fallback.captureMessage('m')
      expect(onlyEvent(fallback.getEvents()).breadcrumbs).toHaveLength(DEFAULT_MAX_BREADCRUMBS)
    })

    it('stores a scrubbed copy, detached from the caller', () => {
      const provider = createProvider({ mode: 'memory' })
      const data: Record<string, unknown> = { path: '/cart', token: 'secret-value' }
      provider.addBreadcrumb({ category: 'navigation', data })
      data.path = '/changed'
      provider.captureMessage('m')

      expect(onlyEvent(provider.getEvents()).breadcrumbs[0].data).toEqual({
        path: '/cart',
        token: '[REDACTED]',
      })
    })
  })

  describe('beforeSend', () => {
    it('records the event the hook returns', () => {
      const provider = createProvider({
        mode: 'memory',
        beforeSend: (event) => ({ ...event, tags: { ...event.tags, reviewed: true } }),
      })
      provider.captureMessage('m')
      expect(onlyEvent(provider.getEvents()).tags).toEqual({ reviewed: true })
    })

    it('drops the event when the hook returns null', () => {
      const provider = createProvider({ mode: 'memory', beforeSend: () => null })
      expect(provider.captureException(new Error('x'))).toBeUndefined()
      expect(provider.getEvents()).toEqual([])
    })

    it('drops the event and warns once when the hook throws', () => {
      const provider = createProvider({
        mode: 'memory',
        beforeSend: () => {
          throw new Error('hook bug')
        },
      })
      expect(provider.captureException(new Error('a'))).toBeUndefined()
      expect(provider.captureMessage('b')).toBeUndefined()

      expect(provider.getEvents()).toEqual([])
      expect(warn).toHaveBeenCalledTimes(1)
      expect(String(warn.mock.calls[0][0])).toContain('beforeSend threw (hook bug)')
    })
  })

  describe('recorded events', () => {
    it('keeps the newest maxEvents and empties on clearEvents', () => {
      const provider = createProvider({ mode: 'memory', maxEvents: 2 })
      provider.captureMessage('one')
      provider.captureMessage('two')
      provider.captureMessage('three')
      expect(provider.getEvents().map((event) => event.message)).toEqual(['two', 'three'])

      provider.clearEvents()
      expect(provider.getEvents()).toEqual([])
      provider.captureMessage('four')
      expect(provider.getEvents().map((event) => event.message)).toEqual(['four'])
    })

    it('keeps DEFAULT_MAX_EVENTS by default', () => {
      const provider = createProvider({ mode: 'memory' })
      for (let index = 0; index < DEFAULT_MAX_EVENTS + 5; index++)
        provider.captureMessage(`${index}`)
      const events = provider.getEvents()
      expect(events).toHaveLength(DEFAULT_MAX_EVENTS)
      expect(events[0].message).toBe('5')
    })

    it('returns a new array each time', () => {
      const provider = createProvider({ mode: 'memory' })
      provider.captureMessage('m')
      provider.getEvents().pop()
      expect(provider.getEvents()).toHaveLength(1)
    })
  })

  it('reports an ErrorEvent passed to captureException by the error it carries', () => {
    const error = new Error('inside event')
    const provider = createProvider({ mode: 'memory' })
    provider.captureException(Object.assign(new Event('error'), { error }))
    expect(onlyEvent(provider.getEvents()).error).toBe(error)
  })

  it('never throws on hostile input and warns once', () => {
    const provider = createProvider({ mode: 'memory' })
    const hostileContext = {
      get tags(): never {
        throw new Error('getter boom')
      },
    }
    expect(provider.captureException(new Error('x'), hostileContext)).toBeUndefined()
    expect(provider.captureMessage('y', 'error', hostileContext)).toBeUndefined()
    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0][0])).toContain('getter boom')
  })

  it('resolves flush to true', async () => {
    await expect(createProvider({ mode: 'memory' }).flush()).resolves.toBe(true)
  })
})

describe('console provider in console mode', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('prints each level with the matching console method and records it', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const info = vi.spyOn(console, 'info').mockImplementation(() => {})
    const debug = vi.spyOn(console, 'debug').mockImplementation(() => {})
    const provider = createProvider()

    provider.captureMessage('fatal one', 'fatal')
    provider.captureMessage('error one', 'error')
    provider.captureMessage('warning one', 'warning')
    provider.captureMessage('info one', 'info')
    provider.captureMessage('debug one', 'debug')

    expect(error.mock.calls.map((call) => call[0])).toEqual([
      '[error-tracking] fatal one',
      '[error-tracking] error one',
    ])
    expect(warn.mock.calls.map((call) => call[0])).toEqual(['[error-tracking] warning one'])
    expect(info.mock.calls.map((call) => call[0])).toEqual(['[error-tracking] info one'])
    expect(debug.mock.calls.map((call) => call[0])).toEqual(['[error-tracking] debug one'])
    expect(provider.getEvents()).toHaveLength(5)
  })

  it('prints the summary line and only the fields the event has', () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    const provider = createProvider()
    const thrown = new RangeError('too far')
    provider.addBreadcrumb({ timestamp: 1, message: 'clicked' })

    const eventId = provider.captureException(thrown, {
      tags: { feature: 'map' },
      route: '/map',
    })

    expect(consoleError).toHaveBeenCalledTimes(1)
    const [line, details] = consoleError.mock.calls[0] as [string, Record<string, unknown>]
    expect(line).toBe('[error-tracking] RangeError: too far')
    expect(details).toEqual({
      eventId,
      level: 'error',
      error: thrown,
      mechanism: { type: 'generic', handled: true },
      route: '/map',
      tags: { feature: 'map' },
      breadcrumbs: [{ timestamp: 1, level: 'info', message: 'clicked' }],
    })
  })

  it('prints nothing in memory mode', () => {
    const methods = (['error', 'warn', 'info', 'debug', 'log'] as const).map((name) =>
      vi.spyOn(console, name).mockImplementation(() => {}),
    )
    const provider = createProvider({ mode: 'memory' })
    provider.captureException(new Error('quiet'))
    provider.captureMessage('quiet', 'warning')

    for (const method of methods) expect(method).not.toHaveBeenCalled()
    expect(provider.getEvents()).toHaveLength(2)
  })

  it('warns once about an unknown mode and prints as console mode', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const info = vi.spyOn(console, 'info').mockImplementation(() => {})
    const provider = createProvider({ mode: 'silent' as never })

    provider.captureMessage('hello')

    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0][0])).toContain('Unknown console provider mode "silent"')
    expect(info).toHaveBeenCalledWith('[error-tracking] hello', expect.any(Object))
  })

  it('still records and returns the id when the console throws', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {
      throw new Error('console is broken')
    })
    const provider = createProvider()
    expect(provider.captureException(new Error('x'))).toMatch(/^[0-9a-f]{32}$/)
    expect(provider.getEvents()).toHaveLength(1)
  })
})

describe('describeThrown', () => {
  it('summarizes errors, error-like objects, strings and other values', () => {
    expect(describeThrown(new TypeError('bad'))).toBe('TypeError: bad')
    expect(describeThrown(new Error(''))).toBe('Error')
    expect(describeThrown({ name: 'ApiError', message: 'nope' })).toBe('ApiError: nope')
    expect(describeThrown({ message: 'anonymous' })).toBe('Error: anonymous')
    expect(describeThrown('text')).toBe('text')
    expect(describeThrown({ code: 1 })).toBe('Non-Error object thrown')
    expect(describeThrown(42)).toBe('Non-Error value thrown: 42')
    expect(describeThrown(null)).toBe('Non-Error value thrown: null')
  })

  it('survives throwing getters and unprintable values', () => {
    const hostile = {
      get message(): never {
        throw new Error('no')
      },
    }
    expect(describeThrown(hostile)).toBe('Non-Error object thrown')
    expect(describeThrown(Symbol('s'))).toBe('Non-Error value thrown: Symbol(s)')
  })
})
