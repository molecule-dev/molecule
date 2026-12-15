// @vitest-environment jsdom
/**
 * Checkout redirect safety: unsafe `checkoutUrl` schemes or protocol-relative
 * URLs must never navigate the page.
 *
 * @module
 */
import { createRawSnippet, flushSync, mount, unmount } from 'svelte'
import { afterEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  checkoutResponse: null as { checkoutUrl?: string; updated?: boolean } | null,
}))

/** Minimal readable store helper for Svelte auto-subscriptions. */
function store<T>(value: T): { subscribe(fn: (v: T) => void): () => void } {
  return {
    subscribe(fn: (v: T) => void) {
      fn(value)
      return () => undefined
    },
  }
}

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

vi.mock('@molecule/app-svelte', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useTranslation: () => ({
    t: (key: string, _values?: unknown, opts?: { defaultValue?: string }) =>
      opts?.defaultValue ?? key,
  }),
}))

vi.mock('@molecule/app-billing-svelte', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  usePricingTiers: () => ({ data: store(null), loading: store(false), error: store(null) }),
  useStartCheckout: () => ({
    start: async () => state.checkoutResponse,
    loading: store(false),
    error: store(null),
  }),
}))

const { default: PlanUpdatedPage } = await import('../PlanUpdatedPage.svelte')
const { default: PricingPage } = await import('../PricingPage.svelte')

const proTier = {
  key: 'pro',
  name: 'Pro',
  prices: [{ period: 'month' as const, price: '$19/mo', stripePriceId: 'price_pro_m' }],
  limits: {},
}

let host: HTMLElement | null = null
let mounted: Record<string, unknown> | null = null

afterEach(() => {
  state.checkoutResponse = null
  if (mounted) unmount(mounted)
  host?.remove()
  mounted = null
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
      mounted = mount(PricingPage, { target: host, props: { tiers: [proTier] } })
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
    mounted = mount(PricingPage, {
      target: host,
      props: {
        tiers: [],
        className: 'custom-page',
        children: createRawSnippet(() => ({
          render: () => '<p data-composed>Billing details</p>',
        })),
      },
    })
    flushSync()

    const section = host.querySelector('[data-mol-id="pricing-page"]')
    expect(section?.classList.contains('custom-page')).toBe(true)
    expect(section?.lastElementChild?.matches('[data-composed]')).toBe(true)
    expect(section?.lastElementChild?.textContent).toBe('Billing details')
  })

  it('renders PlanUpdatedPage children and applies className to the root', () => {
    host = document.createElement('div')
    mounted = mount(PlanUpdatedPage, {
      target: host,
      props: {
        className: 'custom-page',
        children: createRawSnippet(() => ({
          render: () => '<p data-composed>Receipt details</p>',
        })),
      },
    })
    flushSync()

    const section = host.querySelector('[data-mol-id="plan-updated-page"]')
    expect(section?.classList.contains('custom-page')).toBe(true)
    expect(section?.lastElementChild?.matches('[data-composed]')).toBe(true)
    expect(section?.lastElementChild?.textContent).toBe('Receipt details')
  })
})
