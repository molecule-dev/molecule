// @vitest-environment jsdom
/**
 * Unit tests for the Solid `Home` — a port of
 * `@molecule/app-home-page-react/src/__tests__/index.test.ts`:
 * the same test name and the same assertions (a Solid component, like a
 * React one, is a function named after the component).
 *
 * @module
 */

import type { JSX } from 'solid-js'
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

vi.mock('@molecule/app-solid', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useTranslation: () => ({ t: (key: string) => key }),
  useAuth: () => ({ user: () => ({ name: 'Ada' }) }),
}))

const { Home } = await import('../index.js')

const disposers: Array<() => void> = []

afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  document.body.innerHTML = ''
})

/**
 * Mounts a Solid view and returns its rendered HTML.
 *
 * @param view - The JSX view.
 * @returns Rendered markup.
 */
const html = (view: () => JSX.Element): string => {
  const host = document.createElement('div')
  document.body.appendChild(host)
  disposers.push(render(view, host))
  return host.innerHTML
}

describe('@molecule/app-home-page-solid', () => {
  it('exports a Home component', () => {
    expect(typeof Home).toBe('function')
    expect(Home.name).toBe('Home')
  })

  it('merges className onto the root container', () => {
    const markup = html(() => <Home className="home-custom" />)
    expect(markup).toContain('home-custom')
  })

  it('renders children inside the home page', () => {
    const markup = html(() => (
      <Home>
        <span data-child="">Extra</span>
      </Home>
    ))
    expect(markup).toContain('data-child=""')
    expect(markup).toContain('Extra')
  })
})
