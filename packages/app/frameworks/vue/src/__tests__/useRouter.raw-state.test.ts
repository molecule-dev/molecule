// @vitest-environment jsdom
/**
 * Regression test: `useLocation().value.state` stays an unwrapped plain value (not a deep Vue
 * Proxy) so passing `:state="location.state"` to `<Link>` or `navigate()` never fails browser
 * structured cloning in `history.replaceState`.
 */
import { describe, expect, it } from 'vitest'
import { createApp, defineComponent, h, isProxy, nextTick } from 'vue'

import { createMemoryRouter, type RouteLocation } from '@molecule/app-routing'

import { RouterProvider, useLocation } from '../index.js'

describe('useLocation raw state', () => {
  it('keeps location.state unwrapped so it can be structured-cloned and forwarded to navigate', async () => {
    const router = createMemoryRouter({ initialEntries: ['/'] })
    let observed: RouteLocation | undefined

    const Probe = defineComponent({
      setup() {
        const location = useLocation()
        return () => {
          observed = location.value
          return h('span', location.value.pathname)
        }
      },
    })

    const host = document.createElement('div')
    document.body.append(host)
    const app = createApp({
      render: () => h(RouterProvider, { router }, () => h(Probe)),
    })

    try {
      app.mount(host)
      await nextTick()

      router.navigate('/login', {
        replace: true,
        state: { from: { pathname: '/settings', search: '?tab=security' } },
      })
      await nextTick()

      expect(observed?.pathname).toBe('/login')
      expect(isProxy(observed)).toBe(false)
      expect(isProxy(observed?.state)).toBe(false)
      expect(structuredClone(observed?.state)).toEqual({
        from: { pathname: '/settings', search: '?tab=security' },
      })
    } finally {
      app.unmount()
      host.remove()
    }
  })
})
