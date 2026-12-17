// @vitest-environment jsdom

/**
 * Mobile / iOS WebKit OAuth resilience tests for {@link useOAuth}, ported from
 * React's `useOAuth.mobile.test.tsx`.
 *
 * @module
 */

import '@angular/compiler'
import { ChangeDetectionStrategy, Component, provideZonelessChangeDetection } from '@angular/core'
import { type ComponentFixture, TestBed } from '@angular/core/testing'
import { platformBrowser } from '@angular/platform-browser'
import { BrowserTestingModule } from '@angular/platform-browser/testing'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import type { AuthClient } from '@molecule/app-auth'

import { createTestAuthClient } from '../../__tests__/helpers/test-providers.js'
import { provideMolecule } from '../../providers.js'
import { useOAuth, type UseOAuthConfig, type UseOAuthReturn } from '../use-auth-flows.js'

let activeConfig: UseOAuthConfig = {}
let activeOAuth: UseOAuthReturn | null = null
let client: AuthClient<unknown>

@Component({
  changeDetection: ChangeDetectionStrategy.Eager,
  selector: 'app-test-oauth-mobile-probe',
  template: '',
})
class OAuthMobileProbeComponent {
  readonly oauth: UseOAuthReturn = useOAuth(activeConfig)

  constructor() {
    activeOAuth = this.oauth
  }
}

function mount(): ComponentFixture<OAuthMobileProbeComponent> {
  TestBed.configureTestingModule({
    imports: [OAuthMobileProbeComponent],
    providers: [provideZonelessChangeDetection(), provideMolecule({ auth: client })],
  })
  const fixture = TestBed.createComponent(OAuthMobileProbeComponent)
  fixture.detectChanges()
  vi.mocked(client.initialize).mockClear()
  return fixture
}

function oauth(): UseOAuthReturn {
  if (!activeOAuth) throw new Error('the OAuth probe was not mounted')
  return activeOAuth
}

function clearCookies(): void {
  document.cookie = 'mol_oauth_provider=; Path=/; Max-Age=0'
  document.cookie = 'mol_auth=; Path=/; Max-Age=0'
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 6; i++) await Promise.resolve()
}

const originalOpen = window.open
const originalFetch = globalThis.fetch

beforeAll(() => {
  TestBed.initTestEnvironment(BrowserTestingModule, platformBrowser())
})

afterAll(() => {
  TestBed.resetTestEnvironment()
})

beforeEach(() => {
  vi.clearAllMocks()
  client = createTestAuthClient()
  activeConfig = {}
  activeOAuth = null
  sessionStorage.clear()
  clearCookies()
  window.history.replaceState(null, '', '/')
})

afterEach(() => {
  TestBed.resetTestingModule()
  vi.useRealTimers()
  vi.restoreAllMocks()
  Object.defineProperty(window, 'open', {
    configurable: true,
    writable: true,
    value: originalOpen,
  })
  sessionStorage.clear()
  clearCookies()
  window.history.replaceState(null, '', '/')
  globalThis.fetch = originalFetch
})

describe('useOAuth — mobile & iOS WebKit resilience', () => {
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
    activeConfig = { baseURL: '/api', onSuccess, onError }
    mount()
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
    expect(client.setAccessToken).toHaveBeenCalledWith('tok-apple')
    expect(client.setUser).toHaveBeenCalledWith({ id: 'u-apple', email: 'a@example.com' })
    expect(client.initialize).toHaveBeenCalledTimes(1)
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

    activeConfig = { baseURL: '/api' }
    mount()
    await flushMicrotasks()

    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('adopts a cookie-only OAuth response via setSession when initialize() leaves client unauthenticated', async () => {
    window.history.replaceState(null, '', '/?code=cookie-code&state=st-2')
    sessionStorage.setItem('oauth_provider', 'apple')
    vi.mocked(client.isAuthenticated).mockReturnValueOnce(false)

    globalThis.fetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      headers: new Headers(),
      json: async () => ({ props: { id: 'u-cookie-only' } }),
    })) as unknown as typeof fetch

    const onSuccess = vi.fn()
    activeConfig = { baseURL: '/api', onSuccess }
    mount()
    await flushMicrotasks()

    expect(client.setUser).toHaveBeenCalledWith({ id: 'u-cookie-only' })
    expect(client.initialize).toHaveBeenCalledTimes(1)
    expect(client.setSession).toHaveBeenCalledWith({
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
      activeConfig = { baseURL: '/api', onSuccess }
      mount()
      await flushMicrotasks()

      expect(postMessage).toHaveBeenCalledTimes(1)
      expect(closeSpy).toHaveBeenCalledTimes(1)
      expect(onSuccess).not.toHaveBeenCalled()

      vi.advanceTimersByTime(500)
      await flushMicrotasks()

      expect(client.setAccessToken).toHaveBeenCalledWith('tok-mobile')
      expect(client.setUser).toHaveBeenCalledWith({ id: 'u-mobile' })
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
    vi.mocked(client.isAuthenticated).mockReturnValue(true)

    const onSuccess = vi.fn()
    activeConfig = { oauthProviders: ['apple'], onSuccess }
    mount()
    oauth().loginViaPopup('apple')

    document.cookie = 'mol_auth=1; Path=/'
    fakePopup.closed = true

    vi.advanceTimersByTime(500)
    await flushMicrotasks()

    expect(client.refresh).toHaveBeenCalledTimes(1)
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
    activeConfig = { oauthProviders: ['apple'], onSuccess }
    mount()
    oauth().loginViaPopup('apple')

    fakePopup.closed = true

    vi.advanceTimersByTime(500)
    await flushMicrotasks()

    expect(client.refresh).not.toHaveBeenCalled()
    expect(onSuccess).not.toHaveBeenCalled()
  })
})
