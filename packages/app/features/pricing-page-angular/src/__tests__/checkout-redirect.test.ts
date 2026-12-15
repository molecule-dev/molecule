// @vitest-environment jsdom
/**
 * Checkout redirect safety: unsafe `checkoutUrl` schemes or protocol-relative
 * URLs must never navigate the page.
 *
 * @module
 */
import '@angular/compiler'
import {
  type ApplicationRef,
  ChangeDetectionStrategy,
  Component,
  type ComponentRef,
  createComponent,
  provideZonelessChangeDetection,
  type Type,
} from '@angular/core'
import { createApplication } from '@angular/platform-browser'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { provideDomPlacement } from '@molecule/app-angular'

const state = vi.hoisted(() => ({
  checkoutResponse: null as { checkoutUrl?: string; updated?: boolean } | null,
}))

vi.mock('@molecule/app-ui', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getClassMap: () => {
    const called = ['cn', 'maxW', 'sp', 'flex', 'card', 'button', 'stack', 'textSize', 'fontWeight']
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

vi.mock('@molecule/app-angular', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useTranslation: () => ({
    t: (key: string, _values?: unknown, opts?: { defaultValue?: string }) =>
      opts?.defaultValue ?? key,
  }),
}))

vi.mock('@molecule/app-billing-angular', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  usePricingTiers: () => ({ data: () => null, loading: () => false, error: () => null }),
  useStartCheckout: () => ({
    start: async () => state.checkoutResponse,
    loading: () => false,
    error: () => null,
  }),
}))

const { PlanUpdatedPage } = await import('../plan-updated-page.component.js')
const { PricingPage } = await import('../pricing-page.component.js')

const proTier = {
  key: 'pro',
  name: 'Pro',
  prices: [{ period: 'month' as const, price: '$19/mo', stripePriceId: 'price_pro_m' }],
  limits: {},
}

let appRef: ApplicationRef | null = null
let ref: ComponentRef<unknown> | null = null
let host: HTMLElement | null = null

afterEach(() => {
  state.checkoutResponse = null
  ref?.destroy()
  appRef?.destroy()
  host?.remove()
  ref = null
  appRef = null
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
      const Host: Type<unknown> = Component({
        selector: 'pricing-page-redirect-host',
        standalone: true,
        changeDetection: ChangeDetectionStrategy.Eager,
        imports: [PricingPage],
        template: `<section mol-pricing-page [tiers]="tiers"></section>`,
      })(
        class {
          readonly tiers = [proTier]
        },
      )
      appRef = await createApplication({ providers: [provideZonelessChangeDetection()] })
      host = document.createElement('div')
      document.body.appendChild(host)
      ref = createComponent(Host, {
        environmentInjector: appRef.injector,
        hostElement: host,
      })
      appRef.attachView(ref.hostView)
      appRef.tick()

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

/** Mounts a page through a consumer template so Angular resolves projection slots. */
async function mountPage(template: string): Promise<HTMLElement> {
  const Host: Type<unknown> = Component({
    selector: 'pricing-page-composition-host',
    standalone: true,
    changeDetection: ChangeDetectionStrategy.Eager,
    imports: [PricingPage, PlanUpdatedPage],
    template,
  })(class {})
  appRef = await createApplication({
    providers: [provideZonelessChangeDetection(), provideDomPlacement()],
  })
  host = document.createElement('div')
  document.body.appendChild(host)
  ref = createComponent(Host, { environmentInjector: appRef.injector, hostElement: host })
  appRef.attachView(ref.hostView)
  appRef.tick()
  await appRef.whenStable()
  return host
}

describe('Pricing page composition', () => {
  it('renders PricingPage children and applies className to the root', async () => {
    const page = await mountPage(`
      <section mol-pricing-page [tiers]="[]" className="custom-page">
        <p data-composed>Billing details</p>
      </section>
    `)

    const section = page.querySelector('[data-mol-id="pricing-page"]')
    expect(section?.classList.contains('custom-page')).toBe(true)
    expect(section?.lastElementChild?.matches('[data-composed]')).toBe(true)
    expect(section?.lastElementChild?.textContent).toBe('Billing details')
  })

  it('renders PlanUpdatedPage children and applies className to the root', async () => {
    const page = await mountPage(`
      <section mol-plan-updated-page className="custom-page">
        <p data-composed>Receipt details</p>
      </section>
    `)

    const section = page.querySelector('[data-mol-id="plan-updated-page"]')
    expect(section?.classList.contains('custom-page')).toBe(true)
    expect(section?.lastElementChild?.matches('[data-composed]')).toBe(true)
    expect(section?.lastElementChild?.textContent).toBe('Receipt details')
  })
})
