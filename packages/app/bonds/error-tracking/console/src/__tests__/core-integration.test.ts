import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  addBreadcrumb,
  captureException,
  captureMessage,
  flush,
  getProvider,
  hasProvider,
  installGlobalHandlers,
  setProvider,
  setTag,
  setUser,
} from '@molecule/app-error-tracking'

import { createProvider } from '../provider.js'

describe('console bond through @molecule/app-error-tracking', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('records reports made with the core convenience functions, scrubbed by the core', async () => {
    const tracker = createProvider({ mode: 'memory' })
    setProvider(tracker)
    expect(hasProvider()).toBe(true)
    expect(getProvider()).toBe(tracker)

    setUser({ id: 'u-1' })
    setTag('sessionToken', 'leak-tag')
    addBreadcrumb({ category: 'navigation', message: '/checkout?token=leak-crumb' })
    const error = new Error('payment failed')
    const eventId = captureException(error, { extra: { authorization: 'Bearer leak-extra' } })
    captureMessage('retrying', 'warning')
    await expect(flush(100)).resolves.toBe(true)

    const [exceptionEvent, messageEvent] = tracker.getEvents()
    expect(exceptionEvent.eventId).toBe(eventId)
    expect(exceptionEvent.error).toBe(error)
    expect(exceptionEvent.user).toEqual({ id: 'u-1' })
    expect(messageEvent).toMatchObject({ level: 'warning', message: 'retrying' })
    expect(JSON.stringify(tracker.getEvents())).not.toMatch(/leak-tag|leak-crumb|leak-extra/)
  })

  it('reports uncaught errors once installed through the core', () => {
    const target = new EventTarget()
    vi.stubGlobal('window', target)
    const tracker = createProvider({ mode: 'memory' })
    setProvider(tracker)

    const cleanup = installGlobalHandlers()
    target.dispatchEvent(Object.assign(new Event('error'), { error: new Error('uncaught') }))
    cleanup()
    target.dispatchEvent(Object.assign(new Event('error'), { error: new Error('ignored') }))

    expect(tracker.getEvents().map((event) => event.mechanism?.type)).toEqual(['onerror'])
  })
})
