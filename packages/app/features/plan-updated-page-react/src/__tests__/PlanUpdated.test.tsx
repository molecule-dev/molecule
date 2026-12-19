import { createElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { PlanUpdatedProps } from '../PlanUpdated.js'

const { mockUseAuth, mockUseVerifyPaymentReturn } = vi.hoisted(() => ({
  mockUseAuth: vi.fn(),
  mockUseVerifyPaymentReturn: vi.fn(),
}))

vi.mock('@molecule/app-react', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useAuth: mockUseAuth,
  useTranslation: () => ({
    t: (key: string, _values?: unknown, opts?: { defaultValue?: string }) =>
      opts?.defaultValue ?? key,
  }),
  useVerifyPaymentReturn: mockUseVerifyPaymentReturn,
}))

vi.mock('@molecule/app-ui', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getClassMap: () =>
    new Proxy(
      {},
      {
        get: (_target, prop: string) => {
          if (prop === 'cn') return (...names: unknown[]) => names.filter(Boolean).join(' ')
          if (prop === 'sp' || prop === 'textSize' || prop === 'fontWeight' || prop === 'maxW') {
            return () => String(prop)
          }
          if (prop === 'flex') return () => 'flex'
          return String(prop)
        },
      },
    ),
}))

vi.mock('@molecule/app-ui-react', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  Button: ({
    children,
    onClick: _onClick,
    variant: _variant,
    size: _size,
    ...rest
  }: Record<string, unknown> & { children?: ReactNode }) =>
    createElement('button', { 'data-button': '', ...rest }, children),
  Flex: ({ children }: { children?: ReactNode }) =>
    createElement('div', { 'data-flex': '' }, children),
  Icon: () => createElement('span', { 'data-icon': '' }),
  Spinner: () => createElement('span', { 'data-spinner': '' }),
}))

vi.mock('@molecule/app-react/link', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  Link: ({ to, children }: { to: string; children?: ReactNode }) =>
    createElement('a', { href: to }, children),
}))

const { PlanUpdated } = await import('../PlanUpdated.js')

const html = (element: Parameters<typeof renderToStaticMarkup>[0]): string =>
  renderToStaticMarkup(element)

describe('PlanUpdated', () => {
  beforeEach(() => {
    mockUseAuth.mockReturnValue({ state: { initialized: true } })
    mockUseVerifyPaymentReturn.mockReturnValue({
      status: 'idle',
      isReturn: false,
      provider: null,
      transactionId: null,
      error: null,
      retry: vi.fn(),
    })
  })

  it('renders the confirmation on a normal visit', () => {
    const markup = html(createElement(PlanUpdated))
    expect(markup).toContain('data-mol-id="plan-updated-page"')
    expect(markup).toContain('Thank you!')
  })

  it('renders children and merges className on the page root', () => {
    const markup = html(
      createElement(
        PlanUpdated,
        { className: 'extra-class' },
        createElement('span', null, 'More details'),
      ),
    )
    expect(markup).toContain('class="maxW mxAuto textCenter sp sp extra-class"')
    expect(markup).toContain('<span>More details</span>')
    expect(markup.indexOf('More details')).toBeGreaterThan(markup.indexOf('View receipt'))
  })

  // Until the purchase is confirmed server-side the plan is NOT granted, so a
  // thank-you at this point would be a lie.
  it('shows the spinner while the purchase is being confirmed', () => {
    mockUseVerifyPaymentReturn.mockReturnValue({
      status: 'verifying',
      isReturn: true,
      provider: 'stripe',
      transactionId: 'cs_live_1',
      error: null,
      retry: vi.fn(),
    })
    const markup = html(createElement(PlanUpdated))
    expect(markup).toContain('data-spinner=""')
    expect(markup).not.toContain('Thank you!')
  })

  it('offers a retry when confirmation fails', () => {
    mockUseVerifyPaymentReturn.mockReturnValue({
      status: 'failed',
      isReturn: true,
      provider: 'stripe',
      transactionId: 'cs_live_1',
      error: new Error('502'),
      retry: vi.fn(),
    })
    const markup = html(createElement(PlanUpdated))
    expect(markup).toContain('data-mol-id="plan-updated-retry"')
    expect(markup).not.toContain('Thank you!')
  })

  it('skips verification when the app opts out', () => {
    html(createElement<PlanUpdatedProps>(PlanUpdated, { verify: false }))
    expect(mockUseVerifyPaymentReturn).toHaveBeenCalledWith(
      expect.objectContaining({ enabled: false }),
    )
  })

  // An app with no billing page (a starter) must not link to one.
  it('leaves the receipt link out when the app has no billing page', () => {
    expect(html(createElement(PlanUpdated))).toContain('View receipt')
    const markup = html(createElement<PlanUpdatedProps>(PlanUpdated, { receiptHref: null }))
    expect(markup).not.toContain('View receipt')
    expect(markup).toContain('Thank you!')
  })

  it('shows the unverified state on direct visits when requireVerified is true', () => {
    const markup = html(
      createElement<PlanUpdatedProps>(PlanUpdated, {
        requireVerified: true,
        receiptHref: '/settings',
      }),
    )
    expect(markup).toContain('data-mol-id="plan-updated-unverified"')
    expect(markup).toContain('No payment to confirm.')
    expect(markup).toContain('href="/settings"')
    expect(markup).not.toContain('Thank you!')
  })

  it('shows the spinner before verification starts on a return URL (no 1-frame flash)', () => {
    mockUseAuth.mockReturnValue({ state: { initialized: true, user: { id: 'u1' } } })
    mockUseVerifyPaymentReturn.mockReturnValue({
      status: 'idle',
      isReturn: true,
      provider: 'stripe',
      transactionId: 'cs_live_1',
      error: null,
      retry: vi.fn(),
    })
    const markup = html(createElement<PlanUpdatedProps>(PlanUpdated, { requireVerified: true }))
    expect(markup).toContain('data-spinner=""')
    expect(markup).not.toContain('No payment to confirm.')
    expect(markup).not.toContain('Thank you!')
  })

  it('renders confirmation once verified even after cleanUrl strips query params', () => {
    mockUseVerifyPaymentReturn.mockReturnValue({
      status: 'verified',
      isReturn: false,
      provider: 'stripe',
      transactionId: null,
      error: null,
      retry: vi.fn(),
    })
    const markup = html(createElement<PlanUpdatedProps>(PlanUpdated, { requireVerified: true }))
    expect(markup).toContain('data-mol-id="plan-updated-page"')
    expect(markup).toContain('Thank you!')
  })
})
