// @vitest-environment jsdom

/**
 * Mobile / iOS WebKit OAuth resilience tests for {@link useOAuth}, ported from
 * React's `useOAuth.mobile.test.tsx`.
 *
 * @module
 */

import { flushSync, mount, unmount } from 'svelte'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import Host from '@molecule/app-framework-conformance/adapters/svelte-bindings/Host.svelte'

import { setMoleculeContext } from '../../context.js'
import { useOAuth, type UseOAuthConfig, type UseOAuthReturn } from '../useOAuth.js'

const { mockClient } = vi.hoisted(() => ({
  mockClient: {
    setAccessToken: vi.fn(),
    setUser: vi.fn(),
    setSession: vi.fn(),
    initialize: vi.fn(async () => {}),
    refresh: vi.fn(async () => ({ user: { id: 'u-cookie' } })),
    isAuthenticated: vi.fn(() => true),
  },
}))

vi.mock('../../context.js', () => ({
  setMoleculeContext: vi.fn(),
  useAuthClient: () => mockClient,
}))

const originalOpen = window.open
const hosts: Array<() => Promise<void>> = []

function clearCookies(): void {
  document.cookie = 'mol_oauth_provider=; Path=/; Max-Age=0'
  document.cookie = 'mol_auth=; Path=/; Max-Age=0'
}

function mountOAuth(config: UseOAuthConfig): UseOAuthReturn {
  const captured: { result?: UseOAuthReturn } = {}
  const container = document.createElement('div')
  document.body.appendChild(container)
  const app = mount(Host, {
    target: container,
    props: {
      config: {},
      setMoleculeContext,
      run: () => {
        captured.result = useOAuth(config)
      },
    },
  })
  flushSync()
  const result = captured.result
  if (result === undefined) throw new Error('the host never ran the hook')
  hosts.push(async () => {
    await unmount(app)
    container.remove()
  })
  return result
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 6; i++) await Promise.resolve()
  flushSync()
}

describe('useOAuth — mobile & iOS WebKit resilience', () => {
  const originalFetch = globalThis.fetch

  beforeEach(() => {
    vi.clearAllMocks()
    sessionStorage.clear()
    clearCookies()
    window.history.replaceState(null, '', '/')
  })

  afterEach(async () => {
    for (const stop of hosts.splice(0)) await stop()
    vi.useRealTimers()
    Object.defineProperty(window, 'open', {
      configurable: true,
      writable: true,
      value: originalOpen,
    })
    vi.restoreAllMocks()
    sessionStorage.clear()
    clearCookies()
    document.body.innerHTML = ''
    window.history.replaceState(null, '', '/')
    globalThis.fetch = originalFetch
  })

  it('completes callback via mol_oauth_provider cookie when sessionStorage is empty (iOS WebKit swap)', async () => {
    window.history.replaceState(null, '', '/?code=apple-code-1&state=st-1')
    document.cookie = 'mol_oauth_provider=apple; Path=/'

    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ authorization: 'bearer tok-apple' }),
      json: async () => ({ props: { id: 'u-apple', email: 'a@example.com' } }),
    }))
    globalThis.fetch = fetchMock as unknown as typeof fetch

    const onSuccess = vi.fn()
    const onError = vi.fn()
    mountOAuth({ baseURL: '/api', onSuccess, onError })
    await flushMicrotasks()

    expect(fetchMock).toHaveBeenCalledWith(
      '/api/users/log-in/oauth',
      expect.objectContaining({
        method: 'POST',
        credentials: 'include',
        body: JSON.stringify({
          server: 'apple',
          code: 'apple-code-1',
          state: 'st-1',
          redirect_uri: window.location.origin,
        }),
      }),
    )
    expect(mockClient.setAccessToken).toHaveBeenCalledWith('tok-apple')
    expect(mockClient.setUser).toHaveBeenCalledWith({ id: 'u-apple', email: 'a@example.com' })
    expect(mockClient.initialize).toHaveBeenCalledTimes(1)
    expect(onSuccess).toHaveBeenCalledTimes(1)
    expect(onError).not.toHaveBeenCalled()
    expect(document.cookie).not.toContain('mol_oauth_provider=apple')
    expect(window.location.search).toBe('')
  })

  it('ignores malformed mol_oauth_provider cookie values (counterexample)', async () => {
    window.history.replaceState(null, '', '/?code=stray-code&state=st-1')
    document.cookie = 'mol_oauth_provider=../evil; Path=/'

    const fetchMock = vi.fn()
    globalThis.fetch = fetchMock as unknown as typeof fetch

    mountOAuth({ baseURL: '/api' })
    await flushMicrotasks()

    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('adopts a cookie-only OAuth response via setSession when initialize() leaves client unauthenticated', async () => {
    window.history.replaceState(null, '', '/?code=cookie-code&state=st-2')
    sessionStorage.setItem('oauth_provider', 'apple')
    mockClient.isAuthenticated.mockReturnValueOnce(false)

    globalThis.fetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      headers: new Headers(),
      json: async () => ({ props: { id: 'u-cookie-only' } }),
    })) as unknown as typeof fetch

    const onSuccess = vi.fn()
    mountOAuth({ baseURL: '/api', onSuccess })
    await flushMicrotasks()

    expect(mockClient.setUser).toHaveBeenCalledWith({ id: 'u-cookie-only' })
    expect(mockClient.initialize).toHaveBeenCalledTimes(1)
    expect(mockClient.setSession).toHaveBeenCalledWith({
      accessToken: '',
      user: { id: 'u-cookie-only' },
    })
    expect(onSuccess).toHaveBeenCalledTimes(1)
  })

  it('completes inline when mobile browser ignores window.close() inside an OAuth popup', async () => {
    vi.useFakeTimers()
    window.history.replaceState(null, '', '/?code=popup-code&state=st-3')
    document.cookie = 'mol_oauth_provider=apple; Path=/'

    const postMessage = vi.fn()
    const closeSpy = vi.spyOn(window, 'close').mockImplementation(() => {})
    const originalOpener = window.opener
    const originalName = window.name
    Object.defineProperty(window, 'opener', { value: { postMessage }, configurable: true })
    window.name = 'molecule-oauth-popup'

    globalThis.fetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ authorization: 'Bearer tok-mobile' }),
      json: async () => ({ props: { id: 'u-mobile' } }),
    })) as unknown as typeof fetch

    try {
      const onSuccess = vi.fn()
      mountOAuth({ baseURL: '/api', onSuccess })
      await flushMicrotasks()

      expect(postMessage).toHaveBeenCalledTimes(1)
      expect(closeSpy).toHaveBeenCalledTimes(1)
      expect(onSuccess).not.toHaveBeenCalled()

      vi.advanceTimersByTime(500)
      await flushMicrotasks()

      expect(mockClient.setAccessToken).toHaveBeenCalledWith('tok-mobile')
      expect(mockClient.setUser).toHaveBeenCalledWith({ id: 'u-mobile' })
      expect(onSuccess).toHaveBeenCalledTimes(1)
    } finally {
      Object.defineProperty(window, 'opener', { value: originalOpener, configurable: true })
      window.name = originalName
      closeSpy.mockRestore()
    }
  })

  it('recovers opener session when popup closes after setting mol_auth=1 (severed opener)', async () => {
    vi.useFakeTimers()
    const fakePopup = { closed: false, close: vi.fn(), focus: vi.fn() }
    Object.defineProperty(window, 'open', {
      configurable: true,
      writable: true,
      value: () => fakePopup,
    })

    const onSuccess = vi.fn()
    const oauth = mountOAuth({ oauthProviders: ['apple'], onSuccess })
    oauth.loginViaPopup('apple')

    document.cookie = 'mol_auth=1; Path=/'
    fakePopup.closed = true

    vi.advanceTimersByTime(500)
    await flushMicrotasks()

    expect(mockClient.refresh).toHaveBeenCalledTimes(1)
    expect(onSuccess).toHaveBeenCalledTimes(1)
  })

  it('does NOT call refresh when user closes popup without signing in (counterexample)', async () => {
    vi.useFakeTimers()
    const fakePopup = { closed: false, close: vi.fn(), focus: vi.fn() }
    Object.defineProperty(window, 'open', {
      configurable: true,
      writable: true,
      value: () => fakePopup,
    })

    const onSuccess = vi.fn()
    const oauth = mountOAuth({ oauthProviders: ['apple'], onSuccess })
    oauth.loginViaPopup('apple')

    fakePopup.closed = true

    vi.advanceTimersByTime(500)
    await flushMicrotasks()

    expect(mockClient.refresh).not.toHaveBeenCalled()
    expect(onSuccess).not.toHaveBeenCalled()
  })
})
