// @vitest-environment jsdom
/**
 * Checkout redirect safety: unsafe `checkoutUrl` schemes or protocol-relative
 * URLs must never navigate the page.
 *
 * @module
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  checkoutResponse: null as { checkoutUrl?: string; updated?: boolean } | null,
}))

vi.mock('@molecule/app-ui', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getClassMap: () => {
    const called = ['cn', 'flex', 'card', 'button']
    const handler: ProxyHandler<Record<string, unknown>> = {
      get(_target, prop) {
        const token = String(prop)
        if (token === 'cn') {
          return (...cls: unknown[]) =>
            cls.filter((c) => typeof c === 'string' && c.length > 0).join(' ')
        }
        if (called.includes(token)) return (..._args: unknown[]) => token
        return token
      },
    }
    return new Proxy({}, handler)
  },
}))

vi.mock('@molecule/app-react', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useTranslation: () => ({
    t: (key: string, _values?: unknown, opts?: { defaultValue?: string }) =>
      opts?.defaultValue ?? key,
  }),
}))

vi.mock('@molecule/app-billing-react', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  usePricingTiers: () => ({ data: null, loading: false, error: null }),
  useStartCheckout: () => ({
    start: async () => state.checkoutResponse,
    loading: false,
    error: null,
  }),
}))

const { PlanUpdatedPage } = await import('../PlanUpdatedPage.js')
const { PricingPage } = await import('../PricingPage.js')

const proTier = {
  key: 'pro',
  name: 'Pro',
  prices: [{ period: 'month' as const, price: '$19/mo', stripePriceId: 'price_pro_m' }],
  limits: {},
}

let root: Root | null = null
let host: HTMLElement | null = null

afterEach(async () => {
  state.checkoutResponse = null
  if (root) await act(async () => root?.unmount())
  host?.remove()
  root = null
  host = null
  vi.unstubAllGlobals()
})

describe('PricingPage checkout redirect safety', () => {
  it('ignores unsafe checkout redirect URLs', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const assign = vi.fn()
    const reload = vi.fn()
    const originalLocation = window.location
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { ...originalLocation, assign, reload },
    })
    try {
      host = document.createElement('div')
      document.body.appendChild(host)
      root = createRoot(host)
      await act(async () => {
        root?.render(createElement(PricingPage, { tiers: [proTier] }))
      })
      const btn = host.querySelector(
        '[data-mol-id="pricing-page-cta-pro"]',
      ) as HTMLButtonElement | null
      expect(btn).toBeTruthy()
      for (const badUrl of ['javascript:alert(1)', '//evil.example/pay', '/\\evil.example/pay']) {
        state.checkoutResponse = { checkoutUrl: badUrl }
        await act(async () => {
          btn?.click()
        })
      }
      expect(assign).not.toHaveBeenCalled()

      state.checkoutResponse = { checkoutUrl: 'https://checkout.stripe.com/pay/cs_test' }
      await act(async () => {
        btn?.click()
      })
      expect(assign).toHaveBeenCalledWith('https://checkout.stripe.com/pay/cs_test')
    } finally {
      Object.defineProperty(window, 'location', {
        configurable: true,
        value: originalLocation,
      })
    }
  })
})

describe('Pricing page composition', () => {
  it('renders PricingPage children and applies className to the root', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    host = document.createElement('div')
    root = createRoot(host)
    await act(async () => {
      root?.render(
        createElement(
          PricingPage,
          { tiers: [], className: 'custom-page' },
          createElement('p', { 'data-composed': '' }, 'Billing details'),
        ),
      )
    })

    const section = host.querySelector('[data-mol-id="pricing-page"]')
    expect(section?.classList.contains('custom-page')).toBe(true)
    expect(section?.lastElementChild?.matches('[data-composed]')).toBe(true)
    expect(section?.lastElementChild?.textContent).toBe('Billing details')
  })

  it('renders PlanUpdatedPage children and applies className to the root', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    host = document.createElement('div')
    root = createRoot(host)
    await act(async () => {
      root?.render(
        createElement(
          PlanUpdatedPage,
          { className: 'custom-page' },
          createElement('p', { 'data-composed': '' }, 'Receipt details'),
        ),
      )
    })

    const section = host.querySelector('[data-mol-id="plan-updated-page"]')
    expect(section?.classList.contains('custom-page')).toBe(true)
    expect(section?.lastElementChild?.matches('[data-composed]')).toBe(true)
    expect(section?.lastElementChild?.textContent).toBe('Receipt details')
  })
})
