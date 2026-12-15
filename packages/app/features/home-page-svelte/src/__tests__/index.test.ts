// @vitest-environment jsdom
/**
 * Unit tests for the Svelte `Home` — a port of
 * `@molecule/app-home-page-react/src/__tests__/index.test.ts`:
 * the same test name and the same assertions (a compiled Svelte 5
 * component, like a React one, is a function named after the component).
 *
 * @module
 */

import { createRawSnippet, flushSync, mount, type Snippet, unmount } from 'svelte'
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

vi.mock('@molecule/app-svelte', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useTranslation: () => ({ t: (key: string) => key }),
  useAuth: () => ({
    user: {
      subscribe: (fn: (value: { name: string }) => void) => {
        fn({ name: 'Ada' })
        return () => {}
      },
    },
  }),
}))

import type { HomeProps } from '../types.js'

const { Home } = await import('../index.js')

const raw = (markup: string): Snippet => createRawSnippet(() => ({ render: () => markup }))

afterEach(() => {
  document.body.innerHTML = ''
})

/**
 * Mounts {@link Home} with the given props and returns its markup.
 *
 * @param props - Component props.
 * @returns Rendered markup.
 */
const render = (props: HomeProps = {}): string => {
  const target = document.createElement('div')
  document.body.appendChild(target)
  const instance = mount(Home, { target, props })
  flushSync()
  const markup = target.innerHTML
  void unmount(instance)
  target.remove()
  return markup
}

describe('@molecule/app-home-page-svelte', () => {
  it('exports a Home component', () => {
    expect(typeof Home).toBe('function')
    expect(Home.name).toBe('Home')
  })

  it('merges className onto the root container', () => {
    const markup = render({ className: 'home-custom' })
    expect(markup).toContain('home-custom')
  })

  it('renders children inside the home page', () => {
    const markup = render({ children: raw('<span data-child="">Extra</span>') })
    expect(markup).toContain('data-child=""')
    expect(markup).toContain('Extra')
  })
})
