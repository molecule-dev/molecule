// @vitest-environment node
/**
 * SSR safety tests for `@molecule/app-routing-sveltekit`: verifies
 * `createSvelteKitRouter` works in Node (`window === undefined`) without
 * accessing browser globals or attaching global HTTP sign-in listeners across
 * SSR requests.
 *
 * @module
 */

import { afterEach, describe, expect, it, vi } from 'vitest'

import { bond, unbond } from '@molecule/app-bond'

import { createSvelteKitRouter } from '../provider.js'
import type { KitPage, SvelteKitNavigation } from '../types.js'

describe('createSvelteKitRouter SSR compatibility', () => {
  afterEach(() => {
    unbond('http-client')
    unbond('auth-client')
  })

  it('reads request location without accessing window or attaching global HTTP listeners', () => {
    expect(typeof window).toBe('undefined')

    const onAuthError = vi.fn(() => () => undefined)
    bond('http-client', { onAuthError })
    bond('auth-client', {
      getState: () => ({ status: 'unauthenticated' }),
      subscribe: () => () => undefined,
    })

    let currentUrl = new URL('http://127.0.0.1:3000/settings?tab=profile')
    let currentParams: Record<string, string> = { id: '42' }

    // Mirrors SvelteKit's shared server `$app/state` `page` proxy reading per-request state.
    const sharedPage: KitPage = {
      get url() {
        return currentUrl
      },
      get params() {
        return currentParams
      },
      get state() {
        return {}
      },
    }

    const navigation: SvelteKitNavigation = {
      goto: vi.fn(async () => undefined),
      page: sharedPage,
      rootHref: '/',
      onNavigate: () => () => undefined,
    }

    const first = createSvelteKitRouter(navigation)
    expect(first.getLocation()).toMatchObject({
      pathname: '/settings',
      search: '?tab=profile',
      hash: '',
    })
    expect(first.getParams()).toEqual({ id: '42' })
    expect(onAuthError).not.toHaveBeenCalled()

    currentUrl = new URL('http://127.0.0.1:3000/login')
    currentParams = {}

    const second = createSvelteKitRouter(navigation)
    expect(second.getLocation()).toMatchObject({
      pathname: '/login',
      search: '',
      hash: '',
    })
    expect(second.getParams()).toEqual({})
    expect(onAuthError).not.toHaveBeenCalled()
  })
})
