import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { createProvider } from '../provider.js'
import { DSN, sentEnvelope, stubFetch } from './helpers.js'

/** A window-shaped EventTarget; the real ErrorEvent / PromiseRejectionEvent fields are added per event. */
const stubWindow = (): EventTarget => {
  const target = new EventTarget()
  vi.stubGlobal('window', target)
  return target
}

const errorEvent = (fields: Record<string, unknown>): Event =>
  Object.assign(new Event('error'), fields)

const rejectionEvent = (fields: Record<string, unknown>): Event =>
  Object.assign(new Event('unhandledrejection'), fields)

describe('installGlobalHandlers', () => {
  beforeEach(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('reports uncaught errors as unhandled onerror events', async () => {
    const target = stubWindow()
    const fetchMock = stubFetch()
    const provider = createProvider({ dsn: DSN })
    provider.installGlobalHandlers?.()

    target.dispatchEvent(errorEvent({ error: new TypeError('x is undefined'), message: 'ignored' }))
    await provider.flush?.()

    const { event } = sentEnvelope(fetchMock)
    expect(event.level).toBe('error')
    expect(event.exception?.values[0]).toMatchObject({
      type: 'TypeError',
      value: 'x is undefined',
      mechanism: { type: 'onerror', handled: false },
    })
  })

  it('builds an exception from the message and location when no Error object is attached', async () => {
    const target = stubWindow()
    const fetchMock = stubFetch()
    const provider = createProvider({ dsn: DSN })
    provider.installGlobalHandlers?.()

    target.dispatchEvent(
      errorEvent({
        message: 'Uncaught ReferenceError: foo is not defined',
        filename: 'https://app.example.com/a.js',
        lineno: 12,
        colno: 3,
      }),
    )
    await provider.flush?.()

    expect(sentEnvelope(fetchMock).event.exception?.values[0]).toEqual({
      type: 'ReferenceError',
      value: 'foo is not defined',
      mechanism: { type: 'onerror', handled: false },
      stacktrace: {
        frames: [
          {
            filename: 'https://app.example.com/a.js',
            function: '?',
            lineno: 12,
            colno: 3,
            in_app: true,
          },
        ],
      },
    })
  })

  it('drops detail-less cross-origin "Script error." events', async () => {
    const target = stubWindow()
    const fetchMock = stubFetch()
    const provider = createProvider({ dsn: DSN })
    provider.installGlobalHandlers?.()

    target.dispatchEvent(errorEvent({ message: 'Script error.' }))
    target.dispatchEvent(errorEvent({ message: 'Uncaught Script error' }))
    await provider.flush?.()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('reports unhandled rejections of Errors and of primitive reasons', async () => {
    const target = stubWindow()
    const fetchMock = stubFetch()
    const provider = createProvider({ dsn: DSN })
    provider.installGlobalHandlers?.()

    target.dispatchEvent(rejectionEvent({ reason: new Error('load failed') }))
    target.dispatchEvent(rejectionEvent({ reason: 'nope' }))
    target.dispatchEvent(rejectionEvent({ reason: undefined, detail: { reason: 404 } }))
    await provider.flush?.()

    expect(sentEnvelope(fetchMock, 0).event.exception?.values[0]).toMatchObject({
      type: 'Error',
      value: 'load failed',
      mechanism: { type: 'onunhandledrejection', handled: false },
    })
    expect(sentEnvelope(fetchMock, 1).event.exception?.values[0]).toMatchObject({
      type: 'UnhandledRejection',
      value: 'nope',
    })
    expect(sentEnvelope(fetchMock, 2).event.exception?.values[0].value).toBe(
      'Non-Error promise rejection captured with value: 404',
    )
  })

  it('attaches listeners once however often it is called, and cleanup removes them', async () => {
    const target = stubWindow()
    const add = vi.spyOn(target, 'addEventListener')
    const fetchMock = stubFetch()
    const provider = createProvider({ dsn: DSN })

    const first = provider.installGlobalHandlers?.()
    const second = provider.installGlobalHandlers?.()
    expect(second).toBe(first)
    expect(add).toHaveBeenCalledTimes(2) // error + unhandledrejection, once each

    target.dispatchEvent(errorEvent({ error: new Error('once') }))
    await provider.flush?.()
    expect(fetchMock).toHaveBeenCalledTimes(1)

    first?.()
    first?.() // idempotent
    target.dispatchEvent(errorEvent({ error: new Error('after cleanup') }))
    await provider.flush?.()
    expect(fetchMock).toHaveBeenCalledTimes(1)

    // Reinstalling after cleanup attaches a fresh set, and a stale cleanup does not remove it.
    provider.installGlobalHandlers?.()
    first?.()
    target.dispatchEvent(errorEvent({ error: new Error('reinstalled') }))
    await provider.flush?.()
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('returns a no-op cleanup where there is no window (SSR)', () => {
    vi.stubGlobal('window', undefined)
    stubFetch()
    const provider = createProvider({ dsn: DSN })
    const cleanup = provider.installGlobalHandlers?.()
    expect(typeof cleanup).toBe('function')
    expect(() => cleanup?.()).not.toThrow()
  })

  it('never lets a reporting failure escape the listener', async () => {
    const target = stubWindow()
    vi.stubGlobal(
      'fetch',
      vi.fn(() => {
        throw new Error('fetch exploded')
      }),
    )
    vi.stubGlobal('navigator', undefined)
    const provider = createProvider({ dsn: DSN })
    provider.installGlobalHandlers?.()

    expect(() => target.dispatchEvent(errorEvent({ error: new Error('x') }))).not.toThrow()
    expect(() => target.dispatchEvent(rejectionEvent({ reason: new Error('y') }))).not.toThrow()
    await expect(provider.flush?.()).resolves.toBe(true)
  })
})
