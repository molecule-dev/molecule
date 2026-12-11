/**
 * The http-token sync must mirror the auth client's token EXACTLY — including
 * null. Cookie-session APIs (the `@molecule/api-resource-user` model) return no
 * body `accessToken` (the credential is the httpOnly cookie), so after login
 * the auth client's token is null. The old `if (token)` guard kept whatever
 * bearer the http client already held — e.g. a guest session's WS ticket — and
 * the server prefers the Authorization header over the fresh cookie, so every
 * request kept authenticating as the PRIOR (possibly deleted) session and
 * 401'd. Regression for the molecule-dev "Unauthorized after logging in as a
 * guest" bug class.
 */

import { afterEach, describe, expect, it, vi } from 'vitest'

import { unbondSingleton } from '@molecule/app-bond'
import {
  createFetchClient,
  getClient as getHttpClient,
  setAuthGate,
  setAuthTokenSource,
  setClient as setHttpClient,
} from '@molecule/app-http'

import {
  createDefaultAuthClientWithFetchClient,
  createDefaultAuthClientWithHttpSync,
} from '../auth.js'

afterEach(() => {
  vi.unstubAllGlobals()
  delete (globalThis as { document?: unknown }).document
  setAuthGate(null)
  setAuthTokenSource(null)
})

describe('createDefaultAuthClientWithHttpSync', () => {
  it('clears a stale http bearer when login returns no body token (cookie-session API)', async () => {
    const httpClient = createFetchClient({ baseURL: 'http://api.test' })
    setHttpClient(httpClient)
    // Simulate a pre-login bearer from a previous session (e.g. a guest ticket).
    httpClient.setAuthToken('stale-guest-ticket')

    const { authClient, setupAuthDefault } = createDefaultAuthClientWithHttpSync({
      loginEndpoint: '/users/log-in',
    })
    setupAuthDefault()

    // Cookie-session login response: user in `props`, NO accessToken in the body
    // (the real API carries the token only in the httpOnly cookie / header).
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify({ props: { id: 'u1', username: 'real-user' } }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
      ),
    )

    await authClient.login({ email: 'user@example.com', password: 'pw' })

    expect(authClient.getAccessToken()).toBeNull()
    expect(httpClient.getAuthToken()).toBeNull()
  })

  it('propagates a real body token to the http client on login', async () => {
    const httpClient = createFetchClient({ baseURL: 'http://api.test' })
    setHttpClient(httpClient)
    httpClient.setAuthToken('stale-guest-ticket')

    const { authClient, setupAuthDefault } = createDefaultAuthClientWithHttpSync({
      loginEndpoint: '/users/log-in',
    })
    setupAuthDefault()

    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({ accessToken: 'fresh-token', user: { id: 'u1', username: 'u' } }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
      ),
    )

    await authClient.login({ email: 'user@example.com', password: 'pw' })

    expect(httpClient.getAuthToken()).toBe('fresh-token')
  })

  it('replaces prior auth listener when setupAuthDefault is called repeatedly', async () => {
    const httpClient = createFetchClient({ baseURL: 'http://api.test' })
    setHttpClient(httpClient)
    const setTokenSpy = vi.spyOn(httpClient, 'setAuthToken')

    const { authClient, setupAuthDefault } = createDefaultAuthClientWithHttpSync({
      loginEndpoint: '/users/log-in',
    })
    setupAuthDefault()
    setupAuthDefault()
    setTokenSpy.mockClear()

    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({ accessToken: 'once-token', user: { id: 'u1', username: 'u' } }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
      ),
    )

    await authClient.login({ email: 'user@example.com', password: 'pw' })
    expect(setTokenSpy).toHaveBeenCalledTimes(1)
  })

  it('authorizes the first request when the HTTP client is bonded AFTER the auth setup', async () => {
    // xr-molecule-flash-m156: the scaffold emits `setupAuthDefault()` before
    // `setupHttpDefault()` (registry order), so the auth setup read an unbonded
    // fallback and mirrored the restored token into it; the real client bonded
    // afterwards carried nothing and every request after a reload 401'd
    // `{"errors":{"token":["is missing"]}}`. Resolve the client per sync instead.
    unbondSingleton('http-client')
    const { authClient, setupAuthDefault } = createDefaultAuthClientWithHttpSync({
      loginEndpoint: '/users/log-in',
    })
    // A reload restores the persisted token before any HTTP client exists.
    authClient.setAccessToken('restored-token')
    setupAuthDefault()

    const mockFetch = vi.fn<typeof fetch>(
      async () =>
        new Response(JSON.stringify({}), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
    )
    vi.stubGlobal('fetch', mockFetch)

    const httpClient = createFetchClient({ baseURL: 'http://api.test' })
    setHttpClient(httpClient)

    expect(httpClient.getAuthToken()).toBe('restored-token')
    await httpClient.get('/feed')
    // The call's own RequestInit, read as it is typed — no cast.
    const init = mockFetch.mock.calls[0]?.[1]
    expect(init?.headers).toMatchObject({ Authorization: 'Bearer restored-token' })
  })
})

/**
 * The fetch-before-restore race (X1 xr-molecule-flash-m95 +57:23): a page effect runs
 * while `initialize()` is still restoring the session, so its request leaves without the
 * Authorization header and the server answers for an anonymous viewer. These tests hold
 * the restore open and assert the request has not gone out yet.
 */
describe('the default auth bonds hold requests until the session restore settles', () => {
  /** A restore this test releases by hand. */
  const heldRestore = (): {
    started: () => Promise<void>
    release: () => void
  } => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    return {
      started: async () => gate,
      release: () => release(),
    }
  }

  const jsonResponse = (body: unknown): Response =>
    new Response(JSON.stringify(body), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })

  const tick = async (): Promise<void> => {
    await Promise.resolve()
    await Promise.resolve()
  }

  it('createDefaultAuthClientWithHttpSync: a request waits for the restore', async () => {
    const httpClient = createFetchClient({ baseURL: 'http://api.test' })
    setHttpClient(httpClient)
    // The restore probes the current-user endpoint because the presence hint is set.
    ;(globalThis as { document?: unknown }).document = { cookie: 'mol_auth=1' }
    const restore = heldRestore()
    const mockFetch = vi.fn(async (url: string) =>
      String(url).includes('/users/me')
        ? (await restore.started(), jsonResponse({ user: { id: 'u1', username: 'alice' } }))
        : jsonResponse({}),
    )
    vi.stubGlobal('fetch', mockFetch)

    const { authClient, setupAuthDefault } = createDefaultAuthClientWithHttpSync({
      currentUserEndpoint: '/users/me',
    })
    setupAuthDefault()
    const initialized = authClient.initialize()

    const request = httpClient.get('/profiles/alice')
    await tick()
    // Only the restore has gone out; the profile request is waiting for it.
    expect(mockFetch).toHaveBeenCalledTimes(1)

    restore.release()
    await initialized
    await request

    expect(mockFetch).toHaveBeenCalledTimes(2)
    expect(String(mockFetch.mock.calls[1]?.[0])).toContain('/profiles/alice')
  })

  it('createDefaultAuthClientWithFetchClient: a request waits for the restore', async () => {
    ;(globalThis as { document?: unknown }).document = { cookie: 'mol_auth=1' }
    const restore = heldRestore()
    const mockFetch = vi.fn(async (url: string) =>
      String(url).includes('/users/me')
        ? (await restore.started(), jsonResponse({ user: { id: 'u1', username: 'alice' } }))
        : jsonResponse({}),
    )
    vi.stubGlobal('fetch', mockFetch)

    const { authClient, setupAuthDefault } = createDefaultAuthClientWithFetchClient(
      { currentUserEndpoint: '/users/me' },
      { baseURL: 'http://api.test' },
    )
    setupAuthDefault()
    const initialized = authClient.initialize()

    const request = getHttpClient().get('/feed')
    await tick()
    expect(mockFetch).toHaveBeenCalledTimes(1)

    restore.release()
    await initialized
    await request

    expect(mockFetch).toHaveBeenCalledTimes(2)
    expect(String(mockFetch.mock.calls[1]?.[0])).toContain('/feed')
  })

  it('a request made after the restore settles is not held at all', async () => {
    const httpClient = createFetchClient({ baseURL: 'http://api.test' })
    setHttpClient(httpClient)
    const mockFetch = vi.fn(async () => jsonResponse({}))
    vi.stubGlobal('fetch', mockFetch)

    const { authClient, setupAuthDefault } = createDefaultAuthClientWithHttpSync({
      currentUserEndpoint: '/users/me',
    })
    setupAuthDefault()
    await authClient.initialize()

    await httpClient.get('/feed')
    expect(mockFetch).toHaveBeenCalledTimes(1)
  })

  it('the shipped restore cannot be held by the gate (it does not go through the gated client)', async () => {
    // The wiring these helpers ship cannot deadlock on the gate they register: the restore
    // sends its current-user request with `fetch`, not through the bonded client, so even a
    // gate that NEVER settles cannot hold it. (A store that restores through the client has to
    // exempt its own request with `skipAuthGate: true` — see `RequestConfig.skipAuthGate`.)
    ;(globalThis as { document?: unknown }).document = { cookie: 'mol_auth=1' }
    const mockFetch = vi.fn<typeof fetch>(async () =>
      jsonResponse({ user: { id: 'u1', username: 'alice' } }),
    )
    vi.stubGlobal('fetch', mockFetch)

    const { authClient, setupAuthDefault } = createDefaultAuthClientWithHttpSync({
      currentUserEndpoint: '/users/me',
    })
    setupAuthDefault()
    setAuthGate(() => new Promise<void>(() => {}))

    await authClient.initialize()

    expect(mockFetch).toHaveBeenCalledTimes(1)
    expect(String(mockFetch.mock.calls[0]?.[0])).toContain('/users/me')
    expect(authClient.isAuthenticated()).toBe(true)
  })
})
