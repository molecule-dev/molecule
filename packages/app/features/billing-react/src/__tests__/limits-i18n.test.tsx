// @vitest-environment jsdom
/**
 * The default limit rows' own text goes through i18n — the render-level
 * companion of the label-helper tests in `labels.test.ts`: the page mounts
 * with a `t` that marks every key, so a label or the unlimited sentinel that
 * bypassed `t()` would show up as plain English (the gap the conformance
 * kit's pseudo-locale check found in the first tier's rows).
 *
 * @module
 */

import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'

// The limits the tier carries; each test sets its own before mounting.
const state = vi.hoisted(() => ({
  limits: {} as Record<string, unknown>,
  rawResponse: undefined as unknown,
  checkoutResponse: null as { checkoutUrl?: string; updated?: boolean } | null,
}))

// Class tokens echo their own name; Icon records its glyph.
vi.mock('@molecule/app-ui', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getClassMap: () =>
    new Proxy(
      {},
      {
        get: (_target, prop) =>
          prop === 'cn'
            ? (...cls: unknown[]) => cls.filter((c) => typeof c === 'string' && c).join(' ')
            : () => String(prop),
      },
    ),
}))
vi.mock('@molecule/app-ui-react', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  Icon: ({ name }: { name: string }) => createElement('i', { 'data-icon': name }),
}))
// A `t` that marks every key, so a default that bypassed t() renders as
// plain English.
vi.mock('@molecule/app-react', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useTranslation: () => ({ t: (key: string) => `«${key}»` }),
  useAuth: () => ({ isAuthenticated: true }),
}))
// The tiers endpoint's answer, so the page renders its default limit rows.
vi.mock('../hooks.js', () => ({
  usePricingTiers: () => ({
    data:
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
    loading: false,
    error: null,
  }),
  useStartCheckout: () => ({
    start: async () => state.checkoutResponse,
    loading: false,
    error: null,
  }),
  useBillingStatus: () => ({
    data: { planKey: 'pro', category: 'pro', name: 'Pro', limits: {}, isFree: false },
    loading: false,
    error: null,
  }),
  useCancelSubscription: () => ({
    cancel: async () => ({ canceled: true }),
    loading: false,
    error: null,
  }),
}))

const { BillingStatusBadge } = await import('../BillingStatusBadge.js')
const { LimitsItem, LimitsList, PricingPage } = await import('../PricingPage.js')

let root: Root | null = null
let host: HTMLElement | null = null

afterEach(async () => {
  state.rawResponse = undefined
  state.checkoutResponse = null
  if (root) await act(async () => root?.unmount())
  host?.remove()
  root = null
  host = null
})

/**
 * Mounts the page against the limits `state.limits` carries.
 *
 * @returns The tier card's text content.
 */
async function mountPage(): Promise<string> {
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  await act(async () => {
    root?.render(createElement(PricingPage, {}))
  })
  return host.querySelector('[data-mol-id="pricing-tier-pro"]')?.textContent ?? ''
}

describe('PricingPage default limits text', () => {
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
    expect(host?.textContent).toContain('«billing.pricing.error»')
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
      const btn = host?.querySelector(
        '[data-mol-id="pricing-tier-pro"] button',
      ) as HTMLButtonElement | null
      expect(btn).toBeTruthy()
      for (const badUrl of ['javascript:alert(1)', '//evil.example/pay', '/\\evil.example/pay']) {
        state.checkoutResponse = { checkoutUrl: badUrl }
        await act(async () => {
          btn?.click()
        })
      }
      expect(assign).not.toHaveBeenCalled()

      state.checkoutResponse = { checkoutUrl: 'https://checkout.stripe.com/pay/cs_123' }
      await act(async () => {
        btn?.click()
      })
      expect(assign).toHaveBeenCalledWith('https://checkout.stripe.com/pay/cs_123')
    } finally {
      Object.defineProperty(window, 'location', {
        configurable: true,
        value: originalLocation,
      })
    }
  })

  it('renders children inside PricingPage', async () => {
    host = document.createElement('div')
    document.body.appendChild(host)
    root = createRoot(host)
    await act(async () => {
      root?.render(
        createElement(PricingPage, {
          children: createElement('div', { 'data-faq': '' }, 'Custom FAQ'),
        }),
      )
    })
    expect(host.innerHTML).toContain('data-faq=""')
    expect(host.textContent).toContain('Custom FAQ')
  })

  it('renders children inside BillingStatusBadge', async () => {
    host = document.createElement('div')
    document.body.appendChild(host)
    root = createRoot(host)
    await act(async () => {
      root?.render(
        createElement(BillingStatusBadge, {
          children: createElement('span', { 'data-extra': '' }, 'Manage'),
        }),
      )
    })
    expect(host.innerHTML).toContain('data-extra=""')
    expect(host.textContent).toContain('Manage')
  })

  it('forwards className on LimitsList', async () => {
    host = document.createElement('div')
    document.body.appendChild(host)
    root = createRoot(host)
    await act(async () => {
      root?.render(
        createElement(LimitsList, {
          className: 'limits-list-cls',
          children: createElement(LimitsItem, { children: '3 projects' }),
        }),
      )
    })
    expect(host.querySelector('ul')?.className).toContain('limits-list-cls')
  })

  it('forwards className on LimitsItem', async () => {
    host = document.createElement('div')
    document.body.appendChild(host)
    root = createRoot(host)
    await act(async () => {
      root?.render(
        createElement(LimitsItem, {
          className: 'limits-item-cls',
          children: '3 projects',
        }),
      )
    })
    expect(host.querySelector('li')?.className).toContain('limits-item-cls')
  })
})
