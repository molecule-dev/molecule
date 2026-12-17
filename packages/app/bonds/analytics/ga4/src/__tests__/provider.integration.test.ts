/**
 * REAL-DEPENDENCY integration tests — no vi.mock: the real `@molecule/app-analytics` core and
 * the real `@molecule/app-bond` registry underneath.
 *
 * The trap this file pins, as in the PostHog bond: the generated Bond Wiring docs teach
 * `setProvider(provider)`, and the lazy `provider` export cannot receive a measurement ID. That
 * path must degrade to one actionable warning and must never touch the page (no
 * `window.dataLayer`, no script), and a configured provider must deliver through the core's
 * convenience functions.
 *
 * @module
 */

import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  flush,
  group,
  hasProvider,
  identify,
  page,
  reset,
  setProvider,
  track,
} from '@molecule/app-analytics'

import { createProvider, provider } from '../provider.js'
import type { GtagFunction } from '../types.js'

afterEach(() => {
  vi.restoreAllMocks()
})

describe('@molecule/app-analytics-ga4 × REAL @molecule/app-analytics', () => {
  it('CONSUMER PROPERTY: importing the package is safe outside a browser (SSR/test runners)', () => {
    expect(typeof window).toBe('undefined')
    expect(createProvider).toBeTypeOf('function')
    expect(provider).toBeDefined()
  })

  it('CONSUMER PROPERTY + FAILURE DISAMBIGUATION: setProvider(provider) without an ID survives a real app session — one warning, nothing loaded', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    expect(hasProvider()).toBe(false)
    setProvider(provider)
    expect(hasProvider()).toBe(true)
    // Bonding alone is lazy: no warning yet.
    expect(warn).not.toHaveBeenCalled()

    await expect(identify({ userId: 'u1', email: 'u@example.test' })).resolves.toBeUndefined()
    await expect(
      track({ name: 'purchase.completed', properties: { amount: 49.99 } }),
    ).resolves.toBeUndefined()
    await expect(page({ path: '/pricing' })).resolves.toBeUndefined()
    await expect(group('org-1', { plan: 'pro' })).resolves.toBeUndefined()
    await expect(reset()).resolves.toBeUndefined()
    await expect(flush()).resolves.toBeUndefined()

    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('VITE_GA4_MEASUREMENT_ID'))
    expect(Reflect.get(globalThis, 'dataLayer')).toBeUndefined()
  })

  it('createProvider() without an ID returns a complete, resolving no-op provider (fresh warning per create)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const p = createProvider()
    expect(warn).toHaveBeenCalledTimes(1)
    await expect(p.identify({ userId: 'u1' })).resolves.toBeUndefined()
    await expect(p.track({ name: 'x' })).resolves.toBeUndefined()
    await expect(p.page({ path: '/' })).resolves.toBeUndefined()
    await expect(p.group('org-1')).resolves.toBeUndefined()
    await expect(p.reset()).resolves.toBeUndefined()
    await expect(p.flush()).resolves.toBeUndefined()
    await expect(p.updateConsent({ analytics_storage: 'granted' })).resolves.toBeUndefined()
    createProvider()
    expect(warn).toHaveBeenCalledTimes(2)
  })

  it('a configured provider delivers through the core functions, with credentials and personal data removed', async () => {
    const gtag = vi.fn<GtagFunction>()
    setProvider(createProvider({ measurementId: 'G-INTEGRATE1', gtag }))

    await identify({
      userId: 'u-42',
      email: 'jane@example.test',
      name: 'Jane Doe',
      traits: { plan: 'pro' },
    })
    await track({
      name: 'auth.login',
      properties: {
        method: 'password',
        accessToken: 'core-token-secret',
        redirect: '/home?code=c-secret',
      },
    })
    await page({ path: '/pricing', url: '/pricing?ref=nav' })
    await group('org-1', { tier: 'gold' })
    await reset()

    const serialized = JSON.stringify(gtag.mock.calls)
    expect(serialized).not.toContain('core-token-secret')
    expect(serialized).not.toContain('c-secret')
    expect(serialized).not.toContain('jane')
    expect(serialized).not.toContain('Jane')

    const names = gtag.mock.calls.filter((call) => call[0] === 'event').map((call) => call[1])
    expect(names).toEqual(['auth_login', 'page_view', 'join_group'])
    expect(gtag.mock.calls).toContainEqual(['set', { user_id: 'u-42' }])
    expect(gtag.mock.calls).toContainEqual(['set', 'user_properties', { plan: 'pro' }])
    expect(gtag.mock.calls).toContainEqual([
      'event',
      'auth_login',
      {
        method: 'password',
        accessToken: '[REDACTED]',
        redirect: '/home?code=[REDACTED]',
        send_to: 'G-INTEGRATE1',
      },
    ])
  })
})
