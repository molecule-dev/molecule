// @vitest-environment jsdom
import { createRawSnippet, flushSync, mount, unmount } from 'svelte'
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

const { default: CurrencyDisplay } = await import('../CurrencyDisplay.svelte')

const mounted: Array<ReturnType<typeof mount>> = []

afterEach(async () => {
  for (const instance of mounted.splice(0)) await unmount(instance)
  document.body.innerHTML = ''
})

describe('CurrencyDisplay', () => {
  it('renders children and merges className', () => {
    const extraSnippet = createRawSnippet(() => ({
      render: () => '<span data-extra="">incl. VAT</span>',
    }))
    const host = document.createElement('div')
    document.body.appendChild(host)
    mounted.push(
      mount(CurrencyDisplay, {
        target: host,
        props: {
          amount: 19.99,
          currency: 'USD',
          locale: 'en-US',
          className: 'custom-currency',
          children: extraSnippet,
        },
      }),
    )
    flushSync()
    expect(host.innerHTML).toContain('custom-currency')
    expect(host.innerHTML).toContain('$19.99')
    expect(host.innerHTML).toContain('incl. VAT')
  })
})
