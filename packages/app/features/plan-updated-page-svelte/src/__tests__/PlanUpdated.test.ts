// @vitest-environment jsdom
/**
 * Unit tests for `@molecule/app-plan-updated-page-svelte` — a port of
 * `@molecule/app-plan-updated-page-react/src/__tests__/PlanUpdated.test.tsx`:
 * the same behavioral assertions, mounted with Svelte 5 in jsdom and asserted
 * on the markup the component produces.
 *
 * @module
 */

import { createRawSnippet, flushSync, mount, unmount } from 'svelte'
import { readable } from 'svelte/store'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { mockUseAuth, mockUseVerifyPaymentReturn } = vi.hoisted(() => ({
  mockUseAuth: vi.fn(),
  mockUseVerifyPaymentReturn: vi.fn(),
}))

// A ClassMap proxy echoing each accessed member back as its token (e.g.
// `page`), so tests can assert which cm.* class was applied without a real
// bond — the same mock the React tests use.
vi.mock('@molecule/app-ui', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getClassMap: () => {
    const handler: ProxyHandler<Record<string, unknown>> = {
      get(_t, prop) {
        if (prop === 'cn') {
          return (...cls: unknown[]) =>
            cls
              .flat(Infinity)
              .map((c) => (typeof c === 'function' ? c() : c))
              .filter((c) => typeof c === 'string' && c.length > 0)
              .join(' ')
        }
        const token = String(prop)
        return (..._args: unknown[]) => token
      },
    }
    return new Proxy({}, handler)
  },
}))

// A bonded glyph, so the real `Icon` renders an `<svg>` without warning.
vi.mock('@molecule/app-icons', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getIcon: () => ({ paths: [{ d: 'M0 0h1v1H0z' }], viewBox: '0 0 20 20' }),
}))

// The binding hooks the React tests mock, in Svelte's shape (readable stores
// for the value fields), plus a plain `<a href>` stand-in for the router link.
vi.mock('@molecule/app-svelte', async (importOriginal) => {
  const { default: Link } = await import('./stubs/Link.svelte')
  return {
    ...(await importOriginal<Record<string, unknown>>()),
    useAuth: mockUseAuth,
    useTranslation: () => ({
      t: (key: string, _values?: unknown, opts?: { defaultValue?: string }) =>
        opts?.defaultValue ?? key,
    }),
    useVerifyPaymentReturn: mockUseVerifyPaymentReturn,
    Link,
  }
})

const { default: PlanUpdated } = await import('../PlanUpdated.svelte')

const mounted: Array<Record<string, unknown>> = []

afterEach(() => {
  for (const instance of mounted.splice(0)) void unmount(instance)
  document.body.innerHTML = ''
})

/** Mounts {@link PlanUpdated} with the given props and returns the rendered markup. */
const html = (props: Record<string, unknown> = {}): string => {
  const target = document.createElement('div')
  document.body.appendChild(target)
  const instance = mount(PlanUpdated, { target, props })
  mounted.push(instance)
  flushSync()
  return target.innerHTML
}

describe('PlanUpdated', () => {
  beforeEach(() => {
    mockUseAuth.mockReturnValue({ state: readable({ initialized: true }) })
    mockUseVerifyPaymentReturn.mockReturnValue({
      status: readable('idle'),
      isReturn: readable(false),
      provider: readable(null),
      transactionId: readable(null),
      error: readable(null),
      retry: vi.fn(),
    })
  })

  it('renders the confirmation on a normal visit', () => {
    const markup = html()
    expect(markup).toContain('data-mol-id="plan-updated-page"')
    expect(markup).toContain('Thank you!')
  })

  it('renders children and merges className on the page root', () => {
    const markup = html({
      className: 'extra-class',
      children: createRawSnippet(() => ({ render: () => '<span>More details</span>' })),
    })
    expect(markup).toContain('class="maxW mxAuto textCenter sp sp extra-class"')
    expect(markup).toContain('<span>More details</span>')
    expect(markup.indexOf('More details')).toBeGreaterThan(markup.indexOf('View receipt'))
  })

  // Until the purchase is confirmed server-side the plan is NOT granted, so a
  // thank-you at this point would be a lie.
  it('shows the spinner while the purchase is being confirmed', () => {
    mockUseVerifyPaymentReturn.mockReturnValue({
      status: readable('verifying'),
      isReturn: readable(true),
      provider: readable('stripe'),
      transactionId: readable('cs_live_1'),
      error: readable(null),
      retry: vi.fn(),
    })
    const markup = html()
    expect(markup).toContain('role="status"')
    expect(markup).not.toContain('Thank you!')
  })

  it('offers a retry when confirmation fails', () => {
    mockUseVerifyPaymentReturn.mockReturnValue({
      status: readable('failed'),
      isReturn: readable(true),
      provider: readable('stripe'),
      transactionId: readable('cs_live_1'),
      error: readable(new Error('502')),
      retry: vi.fn(),
    })
    const markup = html()
    expect(markup).toContain('data-mol-id="plan-updated-retry"')
    expect(markup).not.toContain('Thank you!')
  })

  it('skips verification when the app opts out', () => {
    html({ verify: false })
    expect(mockUseVerifyPaymentReturn).toHaveBeenCalledWith(
      expect.objectContaining({ enabled: false }),
    )
  })

  it('leaves the receipt link out when the app has no billing page', () => {
    expect(html()).toContain('View receipt')
    const markup = html({ receiptHref: null })
    expect(markup).not.toContain('View receipt')
    expect(markup).toContain('Thank you!')
  })

  it('shows the unverified state on direct visits when requireVerified is true', () => {
    const markup = html({
      requireVerified: true,
      receiptHref: '/settings',
    })
    expect(markup).toContain('data-mol-id="plan-updated-unverified"')
    expect(markup).toContain('No payment to confirm.')
    expect(markup).toContain('href="/settings"')
    expect(markup).not.toContain('Thank you!')
  })

  it('shows the spinner before verification starts on a return URL (no 1-frame flash)', () => {
    mockUseAuth.mockReturnValue({ state: readable({ initialized: true, user: { id: 'u1' } }) })
    mockUseVerifyPaymentReturn.mockReturnValue({
      status: readable('idle'),
      isReturn: readable(true),
      provider: readable('stripe'),
      transactionId: readable('cs_live_1'),
      error: readable(null),
      retry: vi.fn(),
    })
    const markup = html({ requireVerified: true })
    expect(markup).toContain('role="status"')
    expect(markup).not.toContain('No payment to confirm.')
    expect(markup).not.toContain('Thank you!')
  })

  it('renders confirmation once verified even after cleanUrl strips query params', () => {
    mockUseVerifyPaymentReturn.mockReturnValue({
      status: readable('verified'),
      isReturn: readable(false),
      provider: readable('stripe'),
      transactionId: readable(null),
      error: readable(null),
      retry: vi.fn(),
    })
    const markup = html({ requireVerified: true })
    expect(markup).toContain('data-mol-id="plan-updated-page"')
    expect(markup).toContain('Thank you!')
  })
})
