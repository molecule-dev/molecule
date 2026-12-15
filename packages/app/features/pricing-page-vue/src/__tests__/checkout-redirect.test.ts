// @vitest-environment jsdom
/**
 * Checkout redirect safety: unsafe `checkoutUrl` schemes or protocol-relative
 * URLs must never navigate the page.
 *
 * @module
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, ref } from 'vue'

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

vi.mock('@molecule/app-vue', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useTranslation: () => ({
    t: (key: string, _values?: unknown, opts?: { defaultValue?: string }) =>
      opts?.defaultValue ?? key,
  }),
}))

vi.mock('@molecule/app-billing-vue', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  usePricingTiers: () => ({ data: ref(null), loading: ref(false), error: ref(null) }),
  useStartCheckout: () => ({
    start: async () => state.checkoutResponse,
    loading: ref(false),
    error: ref(null),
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

let host: HTMLElement | null = null
let app: ReturnType<typeof createApp> | null = null

afterEach(() => {
  state.checkoutResponse = null
  app?.unmount()
  host?.remove()
  app = null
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
      app = createApp({ render: () => h(PricingPage, { tiers: [proTier] }) })
      app.mount(host)
      await nextTick()
      const btn = host.querySelector(
        '[data-mol-id="pricing-page-cta-pro"]',
      ) as HTMLButtonElement | null
      expect(btn).toBeTruthy()
      for (const badUrl of ['javascript:alert(1)', '//evil.example/pay', '/\\evil.example/pay']) {
        state.checkoutResponse = { checkoutUrl: badUrl }
        btn?.click()
        await nextTick()
        await Promise.resolve()
      }
      expect(assign).not.toHaveBeenCalled()

      state.checkoutResponse = { checkoutUrl: 'https://checkout.stripe.com/pay/cs_test' }
      btn?.click()
      await nextTick()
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
    app = createApp({
      render: () =>
        h(
          PricingPage,
          { tiers: [], className: 'custom-page' },
          {
            default: () => h('p', { 'data-composed': '' }, 'Billing details'),
          },
        ),
    })
    app.mount(host)

    const section = host.querySelector('[data-mol-id="pricing-page"]')
    expect(section?.classList.contains('custom-page')).toBe(true)
    expect(section?.lastElementChild?.matches('[data-composed]')).toBe(true)
    expect(section?.lastElementChild?.textContent).toBe('Billing details')
  })

  it('renders PlanUpdatedPage children and applies className to the root', () => {
    host = document.createElement('div')
    app = createApp({
      render: () =>
        h(PlanUpdatedPage, {
          className: 'custom-page',
          children: h('p', { 'data-composed': '' }, 'Receipt details'),
        }),
    })
    app.mount(host)

    const section = host.querySelector('[data-mol-id="plan-updated-page"]')
    expect(section?.classList.contains('custom-page')).toBe(true)
    expect(section?.lastElementChild?.matches('[data-composed]')).toBe(true)
    expect(section?.lastElementChild?.textContent).toBe('Receipt details')
  })
})
