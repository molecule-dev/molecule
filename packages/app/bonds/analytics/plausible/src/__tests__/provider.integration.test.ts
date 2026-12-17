import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest'

import {
  type AutoTrackingOptions,
  flush,
  getProvider,
  group,
  hasProvider,
  identify,
  page,
  reset,
  setProvider,
  setupAutoTracking,
  track,
} from '@molecule/app-analytics'

import { createProvider } from '../provider.js'
import { sentPayload, stubBrowser, stubFetch } from './helpers.js'

type RouteListener = Parameters<NonNullable<AutoTrackingOptions['router']>['subscribe']>[0]
type AuthListener = Parameters<
  NonNullable<AutoTrackingOptions['authClient']>['addEventListener']
>[0]

let fetchMock: Mock<typeof fetch>

beforeEach(() => {
  vi.resetAllMocks()
  fetchMock = stubFetch()
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  stubBrowser({ href: 'https://app.example.com/', referrer: '' })
  setProvider(createProvider({ domain: 'example.com' }))
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('bonded through @molecule/app-analytics', () => {
  it('is the bonded provider', () => {
    expect(hasProvider()).toBe(true)
    expect(typeof getProvider().track).toBe('function')
  })

  it('sends core track and page calls to Plausible, scrubbed', async () => {
    await track({ name: 'Signup', properties: { plan: 'pro', apiKey: 'sk_live_1' } })
    await page({ path: '/pricing', url: '/pricing?ref=home&token=abc' })
    expect(sentPayload(fetchMock, 0)).toEqual({
      n: 'Signup',
      u: 'https://app.example.com/',
      d: 'example.com',
      r: null,
      p: { plan: 'pro', apiKey: '[REDACTED]' },
    })
    expect(sentPayload(fetchMock, 1)).toEqual({
      n: 'pageview',
      u: 'https://app.example.com/pricing?ref=home&token=[REDACTED]',
      d: 'example.com',
      r: null,
    })
  })

  it('never rejects a core call when Plausible cannot be reached', async () => {
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'))
    await expect(track({ name: 'Signup' })).resolves.toBeUndefined()
    await expect(page({ path: '/' })).resolves.toBeUndefined()
    await expect(flush()).resolves.toBeUndefined()
  })

  it('sends nothing for core identify, group and reset', async () => {
    await identify({ userId: 'u1', email: 'alice@example.com' })
    await group('org_1', { seats: 3 })
    await reset()
    expect(fetchMock).not.toHaveBeenCalled()
  })
})

describe('with core auto-tracking', () => {
  it('turns router changes into absolute, scrubbed pageviews', async () => {
    let routeListener: RouteListener | undefined
    const stop = setupAutoTracking({
      router: {
        subscribe: (listener) => {
          routeListener = listener
          return () => {}
        },
      },
    })
    routeListener?.({ pathname: '/orders', search: '?page=2&session=s1', hash: '#top' }, 'PUSH')
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
    expect(sentPayload(fetchMock)).toEqual({
      n: 'pageview',
      u: 'https://app.example.com/orders?page=2&session=[REDACTED]',
      d: 'example.com',
      r: null,
    })
    stop()
  })

  it('does not send the user id core auto-tracking adds to auth.login', async () => {
    let authListener: AuthListener | undefined
    const stop = setupAutoTracking({
      authClient: {
        addEventListener: (listener) => {
          authListener = listener
          return () => {}
        },
      },
    })
    authListener?.({ type: 'login', user: { id: 'user_42', email: 'alice@example.com' } })
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
    const payload = sentPayload(fetchMock)
    expect(payload).toEqual({
      n: 'auth.login',
      u: 'https://app.example.com/',
      d: 'example.com',
      r: null,
    })
    expect(JSON.stringify(payload)).not.toContain('user_42')
    stop()
  })
})
