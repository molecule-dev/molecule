import { createElement, isValidElement, type ReactElement } from 'react'
import { describe, expect, it, vi } from 'vitest'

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

const { CurrencyDisplay } = await import('../CurrencyDisplay.js')

describe('CurrencyDisplay', () => {
  it('renders children and merges className', () => {
    const extra = createElement('span', { 'data-extra': '' }, 'incl. VAT')
    const el = CurrencyDisplay({
      amount: 19.99,
      currency: 'USD',
      locale: 'en-US',
      className: 'custom-currency',
      children: extra,
    }) as ReactElement<{ className?: string; children?: unknown[] }>

    expect(isValidElement(el)).toBe(true)
    expect(el.props.className).toContain('custom-currency')
    expect(el.props.children).toContain(extra)
  })
})
