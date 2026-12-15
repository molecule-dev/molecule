import { createElement, type ReactElement } from 'react'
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

vi.mock('@molecule/app-react', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useTranslation: () => ({ t: (key: string) => key }),
  useAuth: () => ({ user: { name: 'Ada' } }),
}))

const { Home } = await import('../index.js')

describe('@molecule/app-home-page-react', () => {
  it('exports a Home component', () => {
    expect(typeof Home).toBe('function')
    expect(Home.name).toBe('Home')
  })

  it('merges className onto the root container', () => {
    const tree = Home({ className: 'home-custom' }) as ReactElement<{ className?: string }>
    expect(tree.props.className).toContain('home-custom')
  })

  it('renders children inside the home page', () => {
    const child = createElement('span', { 'data-child': '' }, 'Extra')
    const tree = Home({ children: child }) as ReactElement<{ children?: unknown[] }>
    expect(tree.props.children).toContain(child)
  })
})
