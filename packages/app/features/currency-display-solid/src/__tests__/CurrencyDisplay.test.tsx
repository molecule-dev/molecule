// @vitest-environment jsdom
import { render } from 'solid-js/web'
import { afterEach, describe, expect, it, vi } from 'vitest'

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

const { CurrencyDisplay } = await import('../CurrencyDisplay.jsx')

const disposers: Array<() => void> = []

afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  document.body.innerHTML = ''
})

describe('CurrencyDisplay', () => {
  it('renders children and merges className', () => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    disposers.push(
      render(
        () => (
          <CurrencyDisplay amount={19.99} currency="USD" locale="en-US" className="custom-currency">
            <span data-extra="">incl. VAT</span>
          </CurrencyDisplay>
        ),
        container,
      ),
    )
    expect(container.innerHTML).toContain('custom-currency')
    expect(container.innerHTML).toContain('$19.99')
    expect(container.innerHTML).toContain('incl. VAT')
  })
})
