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
import { API_KEY, ENDPOINT, sentBody, stubFetch } from './helpers.js'

describe('PostHog bond through @molecule/app-error-tracking', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('delivers a capture made with the core convenience functions', async () => {
    const fetchMock = stubFetch()
    setProvider(createProvider({ apiKey: API_KEY, environment: 'production' }))
    expect(hasProvider()).toBe(true)

    setUser({ id: 'u-1' })
    setTag('sessionToken', 'leak-tag')
    addBreadcrumb({ category: 'navigation', message: '/checkout?token=leak-crumb' })
    const eventId = captureException(new Error('payment failed'), {
      extra: { authorization: 'Bearer leak-extra' },
    })
    await expect(flush(1_000)).resolves.toBe(true)

    expect(fetchMock.mock.calls[0][0]).toBe(ENDPOINT)
    const body = sentBody(fetchMock)
    expect(body.uuid).toBe(eventId)
    expect(body.distinct_id).toBe('u-1')
    expect(body.properties.environment).toBe('production')
    expect(body.properties.$exception_list[0].value).toBe('payment failed')
    expect(JSON.stringify(body)).not.toMatch(/leak-tag|leak-crumb|leak-extra/)
  })

  it('keeps the app running when the network is down', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('Failed to fetch')
      }),
    )
    setProvider(createProvider({ apiKey: API_KEY }))

    expect(() => captureException(new Error('offline'))).not.toThrow()
    await expect(flush()).resolves.toBe(true)
  })
})
