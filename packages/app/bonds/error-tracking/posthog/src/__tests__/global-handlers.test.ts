import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { createProvider } from '../provider.js'
import { API_KEY, sentBody, stubFetch } from './helpers.js'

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

  it('reports uncaught errors as unhandled onerror exceptions', async () => {
    const target = stubWindow()
    const fetchMock = stubFetch()
    const provider = createProvider({ apiKey: API_KEY })
    provider.installGlobalHandlers?.()

    target.dispatchEvent(errorEvent({ error: new TypeError('x is undefined'), message: 'ignored' }))
    await provider.flush?.()

    const { properties } = sentBody(fetchMock)
    expect(properties.$exception_level).toBe('error')
    expect(properties.$exception_list[0]).toMatchObject({
      type: 'TypeError',
      value: 'x is undefined',
      mechanism: { type: 'onerror', handled: false, synthetic: false, exception_id: 0 },
    })
  })

  it('builds an exception from the message and location when no Error object is attached', async () => {
    vi.stubGlobal('_posthogChunkIds', {
      'Error\n    at https://app.example.com/a.js:1:1': 'chunk-a',
    })
    const target = stubWindow()
    const fetchMock = stubFetch()
    const provider = createProvider({ apiKey: API_KEY })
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

    expect(sentBody(fetchMock).properties.$exception_list).toEqual([
      {
        type: 'ReferenceError',
        value: 'foo is not defined',
        mechanism: { type: 'onerror', handled: false, synthetic: true, exception_id: 0 },
        stacktrace: {
          type: 'raw',
          frames: [
            {
              platform: 'web:javascript',
              filename: 'https://app.example.com/a.js',
              function: '?',
              in_app: true,
              lineno: 12,
              colno: 3,
              chunk_id: 'chunk-a',
            },
          ],
        },
      },
    ])
  })

  it('drops cross-origin "Script error." events', async () => {
    const target = stubWindow()
    const fetchMock = stubFetch()
    const provider = createProvider({ apiKey: API_KEY })
    provider.installGlobalHandlers?.()

    target.dispatchEvent(errorEvent({ message: 'Script error.' }))
    await provider.flush?.()

    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('reports unhandled rejections, including a CustomEvent detail reason', async () => {
    const target = stubWindow()
    const fetchMock = stubFetch()
    const provider = createProvider({ apiKey: API_KEY })
    provider.installGlobalHandlers?.()

    target.dispatchEvent(rejectionEvent({ reason: new Error('rejected') }))
    target.dispatchEvent(rejectionEvent({ detail: { reason: 'from detail' } }))
    await provider.flush?.()

    expect(sentBody(fetchMock, 0).properties.$exception_list[0]).toMatchObject({
      type: 'Error',
      value: 'rejected',
      mechanism: { type: 'onunhandledrejection', handled: false },
    })
    expect(sentBody(fetchMock, 1).properties.$exception_list[0]).toMatchObject({
      type: 'UnhandledRejection',
      value: 'from detail',
      mechanism: { synthetic: true },
    })
  })

  it('attaches one set of listeners however often it is called, and cleanup removes them', async () => {
    const target = stubWindow()
    const add = vi.spyOn(target, 'addEventListener')
    const fetchMock = stubFetch()
    const provider = createProvider({ apiKey: API_KEY })

    const cleanup = provider.installGlobalHandlers?.()
    expect(provider.installGlobalHandlers?.()).toBe(cleanup)
    expect(add).toHaveBeenCalledTimes(2)

    cleanup?.()
    target.dispatchEvent(errorEvent({ error: new Error('after cleanup') }))
    await provider.flush?.()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('returns a no-op cleanup when there is no window', () => {
    vi.stubGlobal('window', undefined)
    const cleanup = createProvider({ apiKey: API_KEY }).installGlobalHandlers?.()
    expect(() => cleanup?.()).not.toThrow()
  })
})
