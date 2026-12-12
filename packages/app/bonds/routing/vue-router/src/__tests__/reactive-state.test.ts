// @vitest-environment jsdom
/**
 * Regression test: forwarding Vue reactive proxies (such as `reactive(...)` or a deep-ref
 * location state) through `navigate(path, { state })` must unwrap proxies before calling
 * `window.history.replaceState`, where browsers enforce structured cloning.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { reactive, ref } from 'vue'
import { createMemoryHistory, createRouter } from 'vue-router'

import { createVueRouter } from '../provider.js'

const flush = (): Promise<unknown> => new Promise((resolve) => setTimeout(resolve, 0))

describe('vueRouterHistory reactive navigation state', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('unwraps nested Vue reactive proxies before window.history.replaceState structured cloning', async () => {
    const rawReplace = window.history.replaceState.bind(window.history)
    // Simulate Chromium's real structured-clone enforcement on History.replaceState.
    const replaceSpy = vi
      .spyOn(window.history, 'replaceState')
      .mockImplementation((data: unknown, unused: string, url?: string | URL | null) => {
        const cloned = structuredClone(data)
        rawReplace(cloned, unused, url)
      })

    const nestedProxy = reactive({ from: { pathname: '/settings', search: '?tab=profile' } })
    expect(() => structuredClone(nestedProxy)).toThrow()

    const vueRouter = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: '/', component: { template: '<div />' } },
        { path: '/login', component: { template: '<div />' } },
        { path: '/signup', component: { template: '<div />' } },
      ],
    })
    await vueRouter.push('/')
    await vueRouter.isReady()

    const router = createVueRouter({ router: vueRouter, signInPath: false })
    try {
      router.navigate('/login', { state: nestedProxy })
      await flush()
      expect(router.getLocation().pathname).toBe('/login')
      expect(router.getLocation().state).toEqual({
        from: { pathname: '/settings', search: '?tab=profile' },
      })

      const refState = ref({ from: { pathname: '/private' }, items: [reactive({ id: 'a' })] })
      router.navigate('/signup', { replace: true, state: refState.value })
      await flush()
      expect(router.getLocation().pathname).toBe('/signup')
      expect(router.getLocation().state).toEqual({
        from: { pathname: '/private' },
        items: [{ id: 'a' }],
      })
      expect(replaceSpy).toHaveBeenCalled()
    } finally {
      router.destroy()
    }
  })
})
