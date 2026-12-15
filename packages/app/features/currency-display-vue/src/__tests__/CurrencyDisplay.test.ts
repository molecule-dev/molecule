// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApp, defineComponent, h } from 'vue'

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

afterEach(() => {
  document.body.innerHTML = ''
})

describe('CurrencyDisplay', () => {
  it('renders children and merges className', () => {
    const host = document.createElement('div')
    document.body.appendChild(host)
    const app = createApp(
      defineComponent({
        render: () =>
          h(
            CurrencyDisplay,
            { amount: 19.99, currency: 'USD', locale: 'en-US', className: 'custom-currency' },
            { default: () => [h('span', { 'data-extra': '' }, 'incl. VAT')] },
          ),
      }),
    )
    app.mount(host)
    const markup = host.innerHTML
    app.unmount()
    host.remove()
    expect(markup).toContain('custom-currency')
    expect(markup).toContain('$19.99')
    expect(markup).toContain('incl. VAT')
  })
})
