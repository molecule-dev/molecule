/**
 * Tests for the GA4 app analytics provider, driven through a `gtag` spy (no browser globals).
 *
 * @module
 */

import { beforeEach, describe, expect, it, type Mock, vi } from 'vitest'

import type { createProvider as CreateProvider } from '../provider.js'
import type { GtagFunction } from '../types.js'

const ID = 'G-TEST123456'

let createProvider: typeof CreateProvider
let gtag: Mock<GtagFunction>

/** Every command the spy received, as plain arrays. */
const calls = (): unknown[][] => gtag.mock.calls.map((call) => [...call])

/** The commands the spy received, without the one-time `config`. */
const sent = (): unknown[][] => calls().filter((call) => call[0] !== 'config')

beforeEach(async () => {
  vi.resetAllMocks()
  vi.restoreAllMocks()
  // Fresh module state per test: warnings shown once per page and user property names.
  vi.resetModules()
  ;({ createProvider } = await import('../provider.js'))
  gtag = vi.fn<GtagFunction>()
})

describe('createProvider configuration', () => {
  it('touches nothing until the first call, then configures with privacy-first defaults', async () => {
    const p = createProvider({ measurementId: ID, gtag })
    expect(gtag).not.toHaveBeenCalled()

    await p.track({ name: 'signup' })

    expect(gtag.mock.calls).toEqual([
      [
        'config',
        ID,
        {
          send_page_view: false,
          allow_google_signals: false,
          allow_ad_personalization_signals: false,
        },
      ],
      ['event', 'signup', { send_to: ID }],
    ])
  })

  it('configures once across many calls', async () => {
    const p = createProvider({ measurementId: ID, gtag })
    await p.track({ name: 'a' })
    await p.track({ name: 'b' })
    await p.identify({ userId: 'u1' })
    expect(gtag.mock.calls.filter((call) => call[0] === 'config')).toHaveLength(1)
  })

  it('sends consent defaults before config and maps every option to its config field', async () => {
    const p = createProvider({
      measurementId: ` ${ID}\n`,
      gtag,
      consent: { analytics_storage: 'denied', ad_storage: 'denied', wait_for_update: 500 },
      allowGoogleSignals: true,
      allowAdPersonalizationSignals: true,
      serverContainerUrl: 'https://sgtm.example.test',
      debug: true,
    })
    await p.flush()
    await p.track({ name: 'x' })

    expect(gtag.mock.calls.slice(0, 2)).toEqual([
      [
        'consent',
        'default',
        { analytics_storage: 'denied', ad_storage: 'denied', wait_for_update: 500 },
      ],
      [
        'config',
        ID,
        {
          send_page_view: false,
          allow_google_signals: true,
          allow_ad_personalization_signals: true,
          server_container_url: 'https://sgtm.example.test',
          debug_mode: true,
        },
      ],
    ])
  })

  it('omits debug_mode entirely unless debug is true (GA4 treats debug_mode: false as debug)', async () => {
    const p = createProvider({ measurementId: ID, gtag, debug: false })
    await p.track({ name: 'x' })
    expect(calls()[0][2]).not.toHaveProperty('debug_mode')
  })

  it('does not load anything without a measurement ID: one warning naming VITE_GA4_MEASUREMENT_ID, all methods resolve', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const p = createProvider({ gtag })
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('VITE_GA4_MEASUREMENT_ID'))

    await expect(p.identify({ userId: 'u1' })).resolves.toBeUndefined()
    await expect(p.track({ name: 'x' })).resolves.toBeUndefined()
    await expect(p.page({ path: '/' })).resolves.toBeUndefined()
    await expect(p.group('org-1')).resolves.toBeUndefined()
    await expect(p.reset()).resolves.toBeUndefined()
    await expect(p.flush()).resolves.toBeUndefined()
    await expect(p.updateConsent({ analytics_storage: 'granted' })).resolves.toBeUndefined()
    expect(gtag).not.toHaveBeenCalled()
    expect(warn).toHaveBeenCalledTimes(1)
  })

  it('treats a blank measurement ID as missing', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    createProvider({ measurementId: '   ', gtag })
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('not configured'))
  })

  it.each(['UA-12345-1', 'GTM-ABC1234', 'AW-123456789', 'g-abc123', 'mp-api-secret-value'])(
    'refuses %s (not a GA4 measurement ID) without echoing it, and sends nothing',
    async (measurementId) => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const p = createProvider({ measurementId, gtag })
      await p.track({ name: 'x' })

      expect(warn).toHaveBeenCalledTimes(1)
      const message = String(warn.mock.calls[0][0])
      expect(message).toContain('not a Google Analytics 4 ID')
      expect(message).toContain('VITE_GA4_MEASUREMENT_ID')
      expect(message).not.toContain(measurementId)
      expect(gtag).not.toHaveBeenCalled()
    },
  )

  it('does nothing outside a browser when no gtag option is given', async () => {
    expect(typeof window).toBe('undefined')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const p = createProvider({ measurementId: ID })
    await expect(p.track({ name: 'x' })).resolves.toBeUndefined()
    await expect(p.page({ path: '/' })).resolves.toBeUndefined()
    await expect(p.identify({ userId: 'u1' })).resolves.toBeUndefined()
    await expect(p.reset()).resolves.toBeUndefined()
    expect(warn).not.toHaveBeenCalled()
  })
})

describe('track', () => {
  it('rewrites event names to GA4 rules', async () => {
    const p = createProvider({ measurementId: ID, gtag })
    await p.track({ name: 'auth.login' })
    await p.track({ name: 'error' })
    await p.track({ name: '1st purchase' })
    await p.track({ name: 'page_view' })
    await p.track({ name: 'x'.repeat(50) })

    expect(sent().map((call) => call[1])).toEqual([
      'auth_login',
      'custom_error',
      'custom_1st_purchase',
      'page_view',
      'x'.repeat(40),
    ])
  })

  it('flattens properties to GA4 scalars and keeps an ecommerce items array', async () => {
    const p = createProvider({ measurementId: ID, gtag })
    await p.track({
      name: 'purchase',
      properties: {
        value: 12.5,
        currency: 'USD',
        coupon: 'SPRING',
        gift: false,
        meta: { source: 'cart', step: 2 },
        tags: ['a', 'b'],
        at: new Date('2026-01-02T03:04:05Z'),
        nothing: null,
        missing: undefined,
        broken: Number.NaN,
        'order-total': 5,
        items: [{ item_id: 'sku-1', item_name: 'Widget', price: 12.5, quantity: 1 }, 'junk'],
      },
    })

    expect(sent()).toEqual([
      [
        'event',
        'purchase',
        {
          value: 12.5,
          currency: 'USD',
          coupon: 'SPRING',
          gift: false,
          meta: '{"source":"cart","step":2}',
          tags: '["a","b"]',
          at: '2026-01-02T03:04:05.000Z',
          order_total: 5,
          items: [{ item_id: 'sku-1', item_name: 'Widget', price: 12.5, quantity: 1 }],
          send_to: ID,
        },
      ],
    ])
  })

  it('keeps app data from re-routing or re-attributing the event', async () => {
    const p = createProvider({ measurementId: ID, gtag })
    await p.track({
      name: 'x',
      properties: { send_to: 'G-ATTACKER1', user_id: 'someone-else', client_id: 'c', ga_x: 1 },
    })
    expect(sent()[0][2]).toEqual({
      custom_send_to: 'G-ATTACKER1',
      custom_user_id: 'someone-else',
      custom_client_id: 'c',
      custom_ga_x: 1,
      send_to: ID,
    })
  })

  it('ignores timestamp, userId and anonymousId (gtag.js stamps and attributes events itself)', async () => {
    const p = createProvider({ measurementId: ID, gtag })
    await p.track({
      name: 'x',
      timestamp: new Date(0),
      userId: 'u-9',
      anonymousId: 'anon',
      properties: { a: 1 },
    })
    expect(sent()).toEqual([['event', 'x', { a: 1, send_to: ID }]])
  })
})

describe('page', () => {
  it('sets the scrubbed page context, then sends page_view with the same fields', async () => {
    const p = createProvider({ measurementId: ID, gtag })
    await p.page({
      url: 'https://app.example.test/a?token=page-secret&x=1',
      name: 'Article',
      category: 'Docs',
      referrer: 'https://ref.example.test/?session=ref-secret&safe=1',
      properties: { section: 'intro' },
    })

    const context = {
      page_location: 'https://app.example.test/a?token=[REDACTED]&x=1',
      page_referrer: 'https://ref.example.test/?session=[REDACTED]&safe=1',
      page_title: 'Article',
    }
    expect(sent()).toEqual([
      ['set', context],
      ['event', 'page_view', { section: 'intro', page_category: 'Docs', ...context, send_to: ID }],
    ])
  })

  it('uses the previous page as the referrer of a new URL, and keeps it for the same URL', async () => {
    const p = createProvider({ measurementId: ID, gtag })
    await p.page({ url: 'https://app.example.test/one', referrer: 'https://google.example/' })
    await p.page({ url: 'https://app.example.test/two' })
    await p.page({ url: 'https://app.example.test/two' })

    const pageViews = sent().filter((call) => call[1] === 'page_view')
    expect(pageViews.map((call) => (call[2] as Record<string, unknown>).page_referrer)).toEqual([
      'https://google.example/',
      'https://app.example.test/one',
      'https://app.example.test/one',
    ])
    // The repeated URL changes nothing at gtag's global scope.
    expect(sent().filter((call) => call[0] === 'set')).toHaveLength(2)
  })

  it('falls back to path when there is no url', async () => {
    const p = createProvider({ measurementId: ID, gtag })
    await p.page({ path: '/settings' })
    expect(sent()[0]).toEqual(['set', { page_location: '/settings' }])
  })
})

describe('identify', () => {
  it('sets user_id and user properties, never email or name', async () => {
    const p = createProvider({ measurementId: ID, gtag })
    await p.identify({
      userId: 'u-1',
      email: 'jane@example.test',
      name: 'Jane Doe',
      traits: { plan: 'pro', seats: 3, plan_name: 'Pro yearly' },
    })

    expect(sent()).toEqual([
      ['set', { user_id: 'u-1' }],
      ['set', 'user_properties', { plan: 'pro', seats: 3, plan_name: 'Pro yearly' }],
    ])
    expect(JSON.stringify(gtag.mock.calls)).not.toMatch(/jane|Jane/)
  })

  it('drops personal-data traits with one warning per field', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const p = createProvider({ measurementId: ID, gtag })
    await p.identify({
      userId: 'u-1',
      traits: { phone: '+1 555 0100', name: 'Jane', plan: 'pro', email_verified: true },
    })
    await p.identify({ userId: 'u-1', traits: { phone: '+1 555 0100' } })

    expect(sent()).toContainEqual(['set', 'user_properties', { plan: 'pro', email_verified: true }])
    expect(JSON.stringify(gtag.mock.calls)).not.toContain('555')
    expect(warn).toHaveBeenCalledTimes(2)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('"phone"'))
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('"name"'))
  })

  it('refuses an email address as userId with one warning', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const p = createProvider({ measurementId: ID, gtag })
    await p.identify({ userId: 'jane@example.test' })
    await p.identify({ userId: 'jane%40example.test' })

    expect(sent()).toEqual([])
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('user_id was NOT set'))
  })

  it('sends no user_properties command when there are no usable traits', async () => {
    const p = createProvider({ measurementId: ID, gtag })
    await p.identify({ userId: 'u-1' })
    expect(sent()).toEqual([['set', { user_id: 'u-1' }]])
  })
})

describe('group, reset, flush, consent', () => {
  it('group sets the company user property and sends join_group', async () => {
    const p = createProvider({ measurementId: ID, gtag })
    await p.group('org-1', { name: 'Acme', plan: 'pro' })
    expect(sent()).toEqual([
      ['set', 'user_properties', { company: 'org-1' }],
      ['event', 'join_group', { name: 'Acme', plan: 'pro', group_id: 'org-1', send_to: ID }],
    ])
  })

  it('reset clears user_id and every user property set, and starts a new client ID', async () => {
    const p = createProvider({ measurementId: ID, gtag })
    await p.identify({ userId: 'u-1', traits: { plan: 'pro' } })
    await p.group('org-1')
    gtag.mockClear()

    await p.reset()
    const [clearIdentity, clearProperties] = calls()
    expect(clearIdentity).toEqual([
      'set',
      { user_id: null, client_id: expect.stringMatching(/^\d+\.\d+$/) },
    ])
    expect(clearProperties).toEqual(['set', 'user_properties', { plan: null, company: null }])

    gtag.mockClear()
    await p.reset()
    expect(gtag.mock.calls).toHaveLength(1)
    const firstId = (clearIdentity[1] as Record<string, unknown>).client_id
    const secondId = (calls()[0][1] as Record<string, unknown>).client_id
    expect(secondId).not.toBe(firstId)
  })

  it('flush resolves without sending anything', async () => {
    const p = createProvider({ measurementId: ID, gtag })
    await expect(p.flush()).resolves.toBeUndefined()
    expect(gtag).not.toHaveBeenCalled()
  })

  it('updateConsent sends a consent update after configuring', async () => {
    const p = createProvider({ measurementId: ID, gtag })
    await p.updateConsent({ analytics_storage: 'granted' })
    expect(calls().map((call) => call[0])).toEqual(['config', 'consent'])
    expect(calls()[1]).toEqual(['consent', 'update', { analytics_storage: 'granted' }])
  })
})

describe('lazy provider export', () => {
  it('creates an unconfigured provider on first use: one warning, every method resolves', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { provider } = await import('../provider.js')
    expect(warn).not.toHaveBeenCalled()

    await expect(provider.track({ name: 'x' })).resolves.toBeUndefined()
    await expect(provider.identify({ userId: 'u1' })).resolves.toBeUndefined()
    await expect(provider.page({ path: '/' })).resolves.toBeUndefined()
    await expect(provider.group?.('org-1')).resolves.toBeUndefined()
    await expect(provider.reset?.()).resolves.toBeUndefined()
    await expect(provider.flush?.()).resolves.toBeUndefined()
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('VITE_GA4_MEASUREMENT_ID'))
  })
})
