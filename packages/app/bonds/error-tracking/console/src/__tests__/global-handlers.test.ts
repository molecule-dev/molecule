import { afterEach, describe, expect, it, vi } from 'vitest'

import { createProvider } from '../provider.js'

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
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('records uncaught errors as unhandled onerror events', () => {
    const target = stubWindow()
    const provider = createProvider({ mode: 'memory' })
    provider.installGlobalHandlers()
    const error = new TypeError('x is undefined')

    target.dispatchEvent(errorEvent({ error, message: 'Uncaught TypeError: x is undefined' }))

    const [event] = provider.getEvents()
    expect(event.error).toBe(error)
    expect(event.level).toBe('error')
    expect(event.mechanism).toEqual({ type: 'onerror', handled: false })
  })

  it('records the message and location when no error object is attached', () => {
    const target = stubWindow()
    const provider = createProvider({ mode: 'memory' })
    provider.installGlobalHandlers()

    target.dispatchEvent(
      errorEvent({
        message: 'Uncaught ReferenceError: foo is not defined',
        filename: 'https://app.example.com/a.js',
        lineno: 12,
        colno: 3,
      }),
    )

    const [event] = provider.getEvents()
    expect(event).not.toHaveProperty('error')
    expect(event.message).toBe('Uncaught ReferenceError: foo is not defined')
    expect(event.location).toEqual({
      filename: 'https://app.example.com/a.js',
      lineno: 12,
      colno: 3,
    })
  })

  it('skips cross-origin "Script error." events', () => {
    const target = stubWindow()
    const provider = createProvider({ mode: 'memory' })
    provider.installGlobalHandlers()

    target.dispatchEvent(errorEvent({ message: 'Script error.' }))

    expect(provider.getEvents()).toEqual([])
  })

  it('records unhandled rejections, including a CustomEvent detail reason', () => {
    const target = stubWindow()
    const provider = createProvider({ mode: 'memory' })
    provider.installGlobalHandlers()
    const reason = new Error('rejected')

    target.dispatchEvent(rejectionEvent({ reason }))
    target.dispatchEvent(rejectionEvent({ detail: { reason: 'from detail' } }))

    const [first, second] = provider.getEvents()
    expect(first.error).toBe(reason)
    expect(first.mechanism).toEqual({ type: 'onunhandledrejection', handled: false })
    expect(second.error).toBe('from detail')
  })

  it('prints uncaught errors with an Uncaught / Unhandled rejection prefix in console mode', () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    const target = stubWindow()
    const provider = createProvider()
    provider.installGlobalHandlers()

    target.dispatchEvent(errorEvent({ error: new TypeError('x is undefined') }))
    target.dispatchEvent(rejectionEvent({ reason: 'no network' }))

    expect(consoleError.mock.calls.map((call) => call[0])).toEqual([
      '[error-tracking] Uncaught TypeError: x is undefined',
      '[error-tracking] Unhandled rejection: no network',
    ])
  })

  it('attaches one set of listeners however often it is called, and cleanup removes them', () => {
    const target = stubWindow()
    const add = vi.spyOn(target, 'addEventListener')
    const provider = createProvider({ mode: 'memory' })

    const cleanup = provider.installGlobalHandlers()
    expect(provider.installGlobalHandlers()).toBe(cleanup)
    expect(add).toHaveBeenCalledTimes(2)

    cleanup()
    target.dispatchEvent(errorEvent({ error: new Error('after cleanup') }))
    expect(provider.getEvents()).toEqual([])

    // Installing again after cleanup works.
    provider.installGlobalHandlers()
    target.dispatchEvent(errorEvent({ error: new Error('again') }))
    expect(provider.getEvents()).toHaveLength(1)
  })

  it('returns a no-op cleanup when there is no window', () => {
    vi.stubGlobal('window', undefined)
    const cleanup = createProvider({ mode: 'memory' }).installGlobalHandlers()
    expect(() => cleanup()).not.toThrow()
  })
})
