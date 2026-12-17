// @vitest-environment jsdom

/**
 * Mobile / iOS WebKit OAuth resilience tests for {@link useOAuth}.
 *
 * Covers:
 * - Cookie-backed `mol_oauth_provider` fallback when `sessionStorage` is lost
 *   across iOS WebKit cross-site redirects or `window.open()` new tabs.
 * - Case-insensitive `Authorization` scheme parsing (`bearer`, `Token`) and
 *   cookie-only exchange responses (`setSession`).
 * - Popup `window.close()` ignored on mobile tabs: inline fallback completes
 *   the session instead of stranding the tab.
 * - Severed `window.opener` recovery via same-origin `BroadcastChannel` and
 *   popup-close `mol_auth=1` cookie detection (with negative counterexample).
 */

import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mockClient = {
  setAccessToken: vi.fn(),
  setUser: vi.fn(),
  setSession: vi.fn(),
  initialize: vi.fn(async () => {}),
  refresh: vi.fn(async () => ({ user: { id: 'u-cookie' }, accessToken: '' })),
  isAuthenticated: vi.fn(() => true),
}

vi.mock('../useAuth.js', () => ({ useAuthClient: () => mockClient }))

import { useOAuth } from '../useOAuth.js'

const flush = (): Promise<void> =>
  act(async () => {
    await Promise.resolve()
    await Promise.resolve()
  })

function clearCookies(): void {
  document.cookie = 'mol_oauth_provider=; Path=/; Max-Age=0'
  document.cookie = 'mol_auth=; Path=/; Max-Age=0'
}

describe('useOAuth — mobile & iOS WebKit resilience', () => {
  const originalFetch = globalThis.fetch

  beforeEach(() => {
    vi.clearAllMocks()
    sessionStorage.clear()
    clearCookies()
    window.history.replaceState(null, '', '/')
  })

  afterEach(() => {
    cleanup()
    vi.useRealTimers()
    sessionStorage.clear()
    clearCookies()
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
    renderHook(() => useOAuth({ baseURL: '/api', onSuccess, onError }))
    await flush()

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

    renderHook(() => useOAuth({ baseURL: '/api' }))
    await flush()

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
    renderHook(() => useOAuth({ baseURL: '/api', onSuccess }))
    await flush()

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
      renderHook(() => useOAuth({ baseURL: '/api', onSuccess }))
      await flush()

      expect(postMessage).toHaveBeenCalledTimes(1)
      expect(closeSpy).toHaveBeenCalledTimes(1)
      expect(onSuccess).not.toHaveBeenCalled()

      // Window stayed open (`window.closed === false`): fallback finishes inline.
      await act(async () => {
        vi.advanceTimersByTime(500)
        await Promise.resolve()
        await Promise.resolve()
      })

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
    const openSpy = vi.spyOn(window, 'open').mockReturnValue(fakePopup as unknown as Window)

    try {
      const onSuccess = vi.fn()
      const { result } = renderHook(() => useOAuth({ oauthProviders: ['apple'], onSuccess }))
      act(() => result.current.loginViaPopup('apple'))

      // Simulate popup completing sign-in with severed opener: cookie jar gets mol_auth=1, then closes.
      document.cookie = 'mol_auth=1; Path=/'
      fakePopup.closed = true

      await act(async () => {
        vi.advanceTimersByTime(500)
        await Promise.resolve()
        await Promise.resolve()
      })

      expect(mockClient.refresh).toHaveBeenCalledTimes(1)
      expect(onSuccess).toHaveBeenCalledTimes(1)
    } finally {
      openSpy.mockRestore()
    }
  })

  it('does NOT call refresh when user closes popup without signing in (counterexample)', async () => {
    vi.useFakeTimers()
    const fakePopup = { closed: false, close: vi.fn(), focus: vi.fn() }
    const openSpy = vi.spyOn(window, 'open').mockReturnValue(fakePopup as unknown as Window)

    try {
      const onSuccess = vi.fn()
      const { result } = renderHook(() => useOAuth({ oauthProviders: ['apple'], onSuccess }))
      act(() => result.current.loginViaPopup('apple'))

      fakePopup.closed = true

      await act(async () => {
        vi.advanceTimersByTime(500)
        await Promise.resolve()
      })

      expect(mockClient.refresh).not.toHaveBeenCalled()
      expect(onSuccess).not.toHaveBeenCalled()
    } finally {
      openSpy.mockRestore()
    }
  })
})
