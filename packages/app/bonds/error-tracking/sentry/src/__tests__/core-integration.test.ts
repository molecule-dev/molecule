import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  addBreadcrumb,
  captureException,
  flush,
  hasProvider,
  setProvider,
  setTag,
  setUser,
} from '@molecule/app-error-tracking'

import { createProvider } from '../provider.js'
import { DSN, ENDPOINT, sentEnvelope, stubFetch } from './helpers.js'

describe('Sentry bond through @molecule/app-error-tracking', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('delivers a capture made with the core convenience functions', async () => {
    const fetchMock = stubFetch()
    setProvider(createProvider({ dsn: DSN, environment: 'production' }))
    expect(hasProvider()).toBe(true)

    setUser({ id: 'u-1' })
    setTag('sessionToken', 'leak-tag')
    addBreadcrumb({ category: 'navigation', message: '/checkout?token=leak-crumb' })
    const eventId = captureException(new Error('payment failed'), {
      extra: { authorization: 'Bearer leak-extra' },
    })
    await expect(flush(1_000)).resolves.toBe(true)

    expect(eventId).toMatch(/^[0-9a-f]{32}$/)
    expect(fetchMock.mock.calls[0][0]).toBe(ENDPOINT)
    const { event } = sentEnvelope(fetchMock)
    expect(event.event_id).toBe(eventId)
    expect(event.user).toEqual({ id: 'u-1' })
    expect(event.environment).toBe('production')
    expect(event.exception?.values[0].value).toBe('payment failed')
    const body = String(fetchMock.mock.calls[0][1].body)
    expect(body).not.toMatch(/leak-tag|leak-crumb|leak-extra/)
  })

  it('keeps the app running when the network is down', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('Failed to fetch')
      }),
    )
    setProvider(createProvider({ dsn: DSN }))

    expect(() => captureException(new Error('offline'))).not.toThrow()
    await expect(flush()).resolves.toBe(true)
  })
})
