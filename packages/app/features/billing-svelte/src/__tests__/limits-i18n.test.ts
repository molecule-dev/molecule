// @vitest-environment jsdom
/**
 * The default limit rows' own text goes through i18n — a port of
 * `@molecule/app-billing-react/src/__tests__/limits-i18n.test.tsx`: the same
 * test names and assertions, rendered with Svelte 5's client mount in jsdom.
 * The page mounts with a `t` that marks every key, so a label or the
 * unlimited sentinel that bypassed `t()` would show up as plain English.
 *
 * @module
 */

import { createRawSnippet, mount, type Snippet, unmount } from 'svelte'
import { afterEach, describe, expect, it, vi } from 'vitest'

// The limits the tier carries; each test sets its own before mounting.
const state = vi.hoisted(() => ({
  limits: {} as Record<string, unknown>,
  rawResponse: undefined as unknown,
  checkoutResponse: null as { checkoutUrl?: string; updated?: boolean } | null,
}))

// A minimal readable store, so `$store` auto-subscription works in the page.
function store<T>(value: T): { subscribe(fn: (v: T) => void): () => void } {
  return {
    subscribe(fn: (v: T) => void) {
      fn(value)
      return () => undefined
    },
  }
}

// Class tokens echo their own name — the same mock the React tests use.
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
// The icon marker renders nothing: this test reads text, not glyphs.
vi.mock('@molecule/app-ui-svelte', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  Icon: () => ({}),
}))
// A `t` that marks every key, so a default that bypassed t() renders as
// plain English.
vi.mock('@molecule/app-svelte', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useTranslation: () => ({ t: (key: string) => `«${key}»` }),
  useAuth: () => ({ isAuthenticated: store(true) }),
}))
// The tiers endpoint's answer, so the page renders its default limit rows.
vi.mock('../hooks.js', () => ({
  usePricingTiers: () => ({
    data: store(
      state.rawResponse !== undefined
        ? state.rawResponse
        : {
            data: [
              {
                key: 'pro',
                name: 'Pro',
                prices: [{ period: 'month', price: '$19/mo', stripePriceId: 'price_pro_m' }],
                limits: state.limits,
              },
            ],
          },
    ),
    loading: store(false),
    error: store(null),
  }),
  useStartCheckout: () => ({
    start: async () => state.checkoutResponse,
    loading: store(false),
    error: store(null),
  }),
  useBillingStatus: () => ({
    data: store({ planKey: 'pro', category: 'pro', name: 'Pro', limits: {}, isFree: false }),
    loading: store(false),
    error: store(null),
  }),
  useCancelSubscription: () => ({
    cancel: async () => ({ canceled: true }),
    loading: store(false),
    error: store(null),
  }),
}))

const { default: BillingStatusBadge } = await import('../BillingStatusBadge.svelte')
const { default: LimitsItem } = await import('../LimitsItem.svelte')
const { default: LimitsList } = await import('../LimitsList.svelte')
const { default: PricingPage } = await import('../PricingPage.svelte')

const raw = (html: string): Snippet => createRawSnippet(() => ({ render: () => html }))

/** The mounts one test made, destroyed in `afterEach`. */
const apps: Array<ReturnType<typeof mount>> = []

afterEach(() => {
  state.rawResponse = undefined
  state.checkoutResponse = null
  for (const app of apps.splice(0)) unmount(app)
  document.body.innerHTML = ''
  vi.restoreAllMocks()
})

describe('PricingPage default limits text', () => {
  /**
   * Mounts the page against the limits `state.limits` carries.
   *
   * @returns The tier card's text content.
   */
  async function mountPage(): Promise<string> {
    const host = document.createElement('div')
    document.body.appendChild(host)
    const app = mount(PricingPage, { target: host, props: {} })
    apps.push(app)
    return host.querySelector('[data-mol-id="pricing-tier-pro"]')?.textContent ?? ''
  }

  it('renders the default limit labels through i18n', async () => {
    state.limits = { maxProjects: 100, canExport: true }
    const text = await mountPage()
    expect(text).toContain('«billing.pricing.limit.maxProjects»')
    expect(text).toContain('«billing.pricing.limit.canExport»')
    // The humanized English fallback must not leak: only the key renders.
    expect(text).not.toContain('Max projects')
    expect(text).not.toContain('Can export')
  })

  it('renders the unlimited sentinel through i18n', async () => {
    state.limits = { maxSeats: 1_000_000, maxProjects: 500 }
    const text = await mountPage()
    expect(text).toContain('«billing.pricing.unlimited»')
    // A number below the sentinel stays a number.
    expect(text).toContain('500')
    expect(text).not.toContain('Unlimited')
  })

  it('renders the error fallback when tiers payload is not an array', async () => {
    state.rawResponse = '<!doctype html><html></html>'
    await mountPage()
    expect(document.body.textContent).toContain('«billing.pricing.error»')
  })

  it('ignores unsafe checkout redirect URLs', async () => {
    const assign = vi.fn()
    const reload = vi.fn()
    const originalLocation = window.location
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { ...originalLocation, assign, reload },
    })
    try {
      await mountPage()
      const btn = document.querySelector(
        '[data-mol-id="pricing-tier-pro"] button',
      ) as HTMLButtonElement | null
      expect(btn).toBeTruthy()
      for (const badUrl of ['javascript:alert(1)', '//evil.example/pay', '/\\evil.example/pay']) {
        state.checkoutResponse = { checkoutUrl: badUrl }
        btn?.click()
        await Promise.resolve()
      }
      expect(assign).not.toHaveBeenCalled()

      state.checkoutResponse = { checkoutUrl: 'https://checkout.stripe.com/pay/cs_123' }
      btn?.click()
      await Promise.resolve()
      expect(assign).toHaveBeenCalledWith('https://checkout.stripe.com/pay/cs_123')
    } finally {
      Object.defineProperty(window, 'location', {
        configurable: true,
        value: originalLocation,
      })
    }
  })

  it('renders children inside PricingPage', async () => {
    const host = document.createElement('div')
    document.body.appendChild(host)
    const app = mount(PricingPage, {
      target: host,
      props: { children: raw('<div data-faq="">Custom FAQ</div>') },
    })
    apps.push(app)
    expect(host.innerHTML).toContain('data-faq=""')
    expect(host.textContent).toContain('Custom FAQ')
  })

  it('renders children inside BillingStatusBadge', async () => {
    const host = document.createElement('div')
    document.body.appendChild(host)
    const app = mount(BillingStatusBadge, {
      target: host,
      props: { children: raw('<span data-extra="">Manage</span>') },
    })
    apps.push(app)
    expect(host.innerHTML).toContain('data-extra=""')
    expect(host.textContent).toContain('Manage')
  })

  it('forwards className on LimitsList', async () => {
    const host = document.createElement('div')
    document.body.appendChild(host)
    const app = mount(LimitsList, {
      target: host,
      props: { className: 'limits-list-cls', children: raw('<li>3 projects</li>') },
    })
    apps.push(app)
    expect(host.querySelector('ul')?.className).toContain('limits-list-cls')
  })

  it('forwards className on LimitsItem', async () => {
    const host = document.createElement('div')
    document.body.appendChild(host)
    const app = mount(LimitsItem, {
      target: host,
      props: { className: 'limits-item-cls', children: raw('<span>3 projects</span>') },
    })
    apps.push(app)
    expect(host.querySelector('li')?.className).toContain('limits-item-cls')
  })
})
