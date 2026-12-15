/**
 * Composability of `AmountInput`: `children` rendered below the amount field
 * and `className` merged onto the outer container. The same tests run against
 * every framework's port (`check-framework-conformance` holds the titles equal).
 *
 * @module
 */

import type { ReactNode } from 'react'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { createSimpleI18nProvider, setProvider } from '@molecule/app-i18n'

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

vi.mock('@molecule/app-ui-react', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  Button: ({ children }: { children?: ReactNode }) => createElement('button', null, children),
}))

const { AmountInput } = await import('../AmountInput.js')

const html = (el: Parameters<typeof renderToStaticMarkup>[0]): string => renderToStaticMarkup(el)
const noop = (): void => {}
const EXTRA = '<span data-mol-id="ai-extra">extra</span>'

const rootClasses = (markup: string): string[] => {
  const match = /\bclass="([^"]*)"/.exec(markup)
  return match?.[1] ? match[1].split(/\s+/).filter(Boolean) : []
}

afterEach(() => {
  setProvider(createSimpleI18nProvider('en'))
})

describe('AmountInput composability', () => {
  it('renders children inside the outer container, below the amount field', () => {
    const plain = html(createElement(AmountInput, { amount: 10, onAmountChange: noop }))
    const composed = html(
      createElement(
        AmountInput,
        { amount: 10, onAmountChange: noop },
        createElement('span', { 'data-mol-id': 'ai-extra' }, 'extra'),
      ),
    )
    expect(composed).toBe(plain.replace(/<\/div>$/, `${EXTRA}</div>`))
  })

  it('merges className onto the root element', () => {
    const plain = rootClasses(
      html(createElement(AmountInput, { amount: 10, onAmountChange: noop })),
    )
    const merged = rootClasses(
      html(
        createElement(AmountInput, { amount: 10, onAmountChange: noop, className: 'parity-cls' }),
      ),
    )
    expect(plain.length).toBeGreaterThan(0)
    expect(plain).not.toContain('parity-cls')
    expect(merged).toEqual([...plain, 'parity-cls'])
  })
})
