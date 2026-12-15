// @vitest-environment jsdom
/**
 * Unit tests for the Vue `Home` — a port of
 * `@molecule/app-home-page-react/src/__tests__/index.test.ts`:
 * the same test name and the same export assertions, on the value Vue's
 * `defineComponent` produces (a component options object with `name`,
 * rather than React's component function).
 *
 * @module
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApp, defineComponent, h, ref, type VNodeChild } from 'vue'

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

vi.mock('@molecule/app-vue', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useI18nProvider: () => ({
    t: (key: string) => key,
    onLocaleChange: () => () => {},
  }),
  useAuth: () => ({ user: ref({ name: 'Ada' }) }),
}))

const { Home } = await import('../index.js')

afterEach(() => {
  document.body.innerHTML = ''
})

/**
 * Mounts {@link Home} with optional props and slots and returns its HTML.
 *
 * @param props - Component props.
 * @param slots - Optional slots.
 * @returns The rendered markup.
 */
const render = (
  props: Record<string, unknown> = {},
  slots?: Record<string, () => VNodeChild[]>,
): string => {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const app = createApp(defineComponent({ render: () => h(Home, props, slots) }))
  app.mount(host)
  const markup = host.innerHTML
  app.unmount()
  host.remove()
  return markup
}

describe('@molecule/app-home-page-vue', () => {
  it('exports a Home component', () => {
    expect(typeof Home).toBe('object')
    expect(Home.name).toBe('Home')
  })

  it('merges className onto the root container', () => {
    const markup = render({ className: 'home-custom' })
    expect(markup).toContain('home-custom')
  })

  it('renders children inside the home page', () => {
    const viaSlot = render({}, { default: () => [h('span', { 'data-child': '' }, 'Extra')] })
    expect(viaSlot).toContain('data-child=""')
    expect(viaSlot).toContain('Extra')
    const viaProp = render({ children: h('span', { 'data-child': '' }, 'PropExtra') })
    expect(viaProp).toContain('PropExtra')
  })
})
