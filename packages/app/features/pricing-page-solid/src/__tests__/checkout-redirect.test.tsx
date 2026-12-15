// @vitest-environment jsdom
/**
 * Checkout redirect safety: unsafe `checkoutUrl` schemes or protocol-relative
 * URLs must never navigate the page.
 *
 * @module
 */
import { render } from 'solid-js/web'
import { afterEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  checkoutResponse: null as { checkoutUrl?: string; updated?: boolean } | null,
}))

vi.mock('@molecule/app-ui', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getClassMap: () => {
    const handler: ProxyHandler<Record<string, unknown>> = {
      get(_target, prop) {
        if (prop === 'cn') {
          return (...cls: unknown[]) =>
            cls.filter((c) => typeof c === 'string' && c.length > 0).join(' ')
        }
        const token = String(prop)
        return (..._args: unknown[]) => token
      },
    }
    return new Proxy({}, handler)
  },
}))

vi.mock('@molecule/app-solid', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useTranslation: () => ({
    t: (key: string, _values?: unknown, opts?: { defaultValue?: string }) =>
      opts?.defaultValue ?? key,
  }),
}))

vi.mock('@molecule/app-billing-solid', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  usePricingTiers: () => ({ data: () => null, loading: () => false, error: () => null }),
  useStartCheckout: () => ({
    start: async () => state.checkoutResponse,
    loading: () => false,
    error: () => null,
  }),
}))

const { PlanUpdatedPage } = await import('../PlanUpdatedPage.jsx')
const { PricingPage } = await import('../PricingPage.jsx')

const proTier = {
  key: 'pro',
  name: 'Pro',
  prices: [{ period: 'month' as const, price: '$19/mo', stripePriceId: 'price_pro_m' }],
  limits: {},
}

let host: HTMLElement | null = null
let dispose: (() => void) | null = null

afterEach(() => {
  state.checkoutResponse = null
  dispose?.()
  host?.remove()
  dispose = null
  host = null
})

describe('PricingPage checkout redirect safety', () => {
  it('ignores unsafe checkout redirect URLs', async () => {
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
      dispose = render(() => <PricingPage tiers={[proTier]} />, host)
      const btn = host.querySelector(
        '[data-mol-id="pricing-page-cta-pro"]',
      ) as HTMLButtonElement | null
      expect(btn).toBeTruthy()
      for (const badUrl of ['javascript:alert(1)', '//evil.example/pay', '/\\evil.example/pay']) {
        state.checkoutResponse = { checkoutUrl: badUrl }
        btn?.click()
        await Promise.resolve()
        await Promise.resolve()
      }
      expect(assign).not.toHaveBeenCalled()

      state.checkoutResponse = { checkoutUrl: 'https://checkout.stripe.com/pay/cs_test' }
      btn?.click()
      await Promise.resolve()
      await Promise.resolve()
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
  it('renders PricingPage children and applies className to the root', () => {
    host = document.createElement('div')
    dispose = render(
      () => (
        <PricingPage tiers={[]} className="custom-page">
          <p data-composed="">Billing details</p>
        </PricingPage>
      ),
      host,
    )

    const section = host.querySelector('[data-mol-id="pricing-page"]')
    expect(section?.classList.contains('custom-page')).toBe(true)
    expect(section?.lastElementChild?.matches('[data-composed]')).toBe(true)
    expect(section?.lastElementChild?.textContent).toBe('Billing details')
  })

  it('renders PlanUpdatedPage children and applies className to the root', () => {
    host = document.createElement('div')
    dispose = render(
      () => (
        <PlanUpdatedPage className="custom-page">
          <p data-composed="">Receipt details</p>
        </PlanUpdatedPage>
      ),
      host,
    )

    const section = host.querySelector('[data-mol-id="plan-updated-page"]')
    expect(section?.classList.contains('custom-page')).toBe(true)
    expect(section?.lastElementChild?.matches('[data-composed]')).toBe(true)
    expect(section?.lastElementChild?.textContent).toBe('Receipt details')
  })
})
