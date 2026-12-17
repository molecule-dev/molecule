/**
 * Adopting a session an exchange outside the client already established
 * (xr-molecule-flash-m178).
 *
 * @module
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { createJWTAuthClient } from '../index.js'
import type { UserProfile } from '../types.js'

/**
 * A `StorageAdapter` over an object, enough for these tests.
 *
 * @returns The adapter plus a direct read of the backing store.
 */
const createMockStorage = (): {
  getItem: (key: string) => string | null
  setItem: (key: string, value: string) => void
  removeItem: (key: string) => void
  store: Record<string, string>
} => {
  const store: Record<string, string> = {}
  return {
    getItem: (key: string) => store[key] ?? null,
    setItem: (key: string, value: string) => {
      store[key] = value
    },
    removeItem: (key: string) => {
      delete store[key]
    },
    store,
  }
}

/**
 * A fetch-shaped response for the client's `response.ok`/`status`/`json()` reads.
 *
 * @param data - The JSON body.
 * @param status - The HTTP status.
 * @returns The response.
 */
const createMockResponse = <T>(data: T, status = 200) =>
  Promise.resolve({
    ok: status >= 200 && status < 300,
    status,
    statusText: status >= 200 && status < 300 ? 'OK' : 'Error',
    headers: new Headers({ 'content-type': 'application/json' }),
    json: () => Promise.resolve(data),
  })

/**
 * A JWT with an `exp` far enough out that it is not treated as expired.
 *
 * @returns The token.
 */
const createMockJWT = (): string =>
  [
    btoa(JSON.stringify({ alg: 'HS256', typ: 'JWT' })),
    btoa(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600 })),
    btoa('mock-signature'),
  ].join('.')

const user: UserProfile = { id: 'u1', email: 'ann@example.com', name: 'Ann' }

describe('AuthClient.setSession', () => {
  const mockFetch = vi.fn()

  beforeEach(() => {
    vi.stubGlobal('fetch', mockFetch)
    mockFetch.mockReset()
    mockFetch.mockImplementation(() => createMockResponse({}))
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('makes the client authenticated in ONE notification and stores the token and user', () => {
    // The app's own sign-in exchange (an OAuth redirect, a custom endpoint) wrote
    // `setAccessToken` + `setUser`: both setters change their own field only, so a UI reading
    // `state.authenticated` stayed signed out and nine browser assertions timed out.
    const storage = createMockStorage()
    const token = createMockJWT()
    const client = createJWTAuthClient({ storage })
    const listener = vi.fn()
    client.subscribe(listener)

    client.setSession({ accessToken: token, user })

    expect(client.isAuthenticated()).toBe(true)
    expect(client.getState().status).toBe('authenticated')
    expect(client.getState().initialized).toBe(true)
    expect(client.getState().user).toBe(user)
    expect(client.getUser()).toBe(user)
    expect(client.getAccessToken()).toBe(token)
    expect(storage.getItem('molecule:auth:user')).toBe(JSON.stringify(user))
    expect(listener).toHaveBeenCalledTimes(1)
    expect(listener.mock.calls[0][0]).toMatchObject({ authenticated: true, user })
  })

  it('stores a refresh token when the exchange issued one', () => {
    const client = createJWTAuthClient({ storage: createMockStorage() })

    client.setSession({ accessToken: 'token', user, refreshToken: 'refresh' })

    expect(client.getRefreshToken()).toBe('refresh')
  })

  it.each([
    ['setAccessToken, then setUser', ['token', 'user']],
    ['setUser, then setAccessToken', ['user', 'token']],
  ] as const)(
    "the app's own sign-in pair (%s) signs the client in like setSession (xr-molecule-flash-l2064)",
    async (_order, steps) => {
      // An app that posts its own registration and publishes the answer with the two field
      // setters: the header's profile link waited on a signed-out client (m178, l2064). The
      // app's bootstrap restore had already settled signed out.
      mockFetch.mockImplementation(() => createMockResponse({ error: 'no session' }, 401))
      const storage = createMockStorage()
      const token = createMockJWT()
      const client = createJWTAuthClient({ storage })
      await client.initialize()
      expect(client.getState().status).toBe('unauthenticated')
      const listener = vi.fn()
      client.subscribe(listener)

      for (const step of steps) {
        if (step === 'token') client.setAccessToken(token)
        else client.setUser(user)
      }

      expect(client.isAuthenticated()).toBe(true)
      expect(client.getState().status).toBe('authenticated')
      expect(client.getState().initialized).toBe(true)
      expect(client.getUser()).toBe(user)
      expect(client.getAccessToken()).toBe(token)
      expect(storage.getItem('molecule:auth:user')).toBe(JSON.stringify(user))
      expect(listener.mock.calls.at(-1)?.[0]).toMatchObject({ authenticated: true, user })
    },
  )

  it('counterexample: a profile cached over a token restored from storage does not sign in', () => {
    // The token was not handed over by the app this session: only the explicit pair adopts, and
    // an expired stored token must not become a session because a profile was cached over it.
    const storage = createMockStorage()
    const expired = [
      btoa(JSON.stringify({ alg: 'HS256', typ: 'JWT' })),
      btoa(JSON.stringify({ exp: Math.floor(Date.now() / 1000) - 3600 })),
      btoa('mock-signature'),
    ].join('.')
    storage.setItem('molecule:auth:accessToken', expired)
    const client = createJWTAuthClient({ storage })
    const revision = client.getSessionRevision?.()

    client.setUser(user)

    // Adopting a session always moves the revision; the restore this suite's fetch stub answers
    // is the client's own path and is not under test here.
    expect(client.getSessionRevision?.()).toBe(revision)
    expect(client.getState().user).toBe(user)
  })

  it('counterexample: a session event between the two halves disarms the pair', async () => {
    mockFetch.mockImplementation(() => createMockResponse({ error: 'no session' }, 401))
    const client = createJWTAuthClient({ storage: createMockStorage() })
    await client.initialize()

    client.setAccessToken('first')
    client.setAccessToken('second')
    client.setAccessToken(null)
    client.setUser(user)

    expect(client.isAuthenticated()).toBe(false)
    expect(client.getAccessToken()).toBeNull()
  })

  it('counterexample: a saved profile on a signed-in client is a profile update, not a new session', () => {
    const client = createJWTAuthClient({ storage: createMockStorage() })
    client.setSession({ accessToken: 'token', user })
    const revision = client.getSessionRevision?.()
    const saved = { ...user, name: 'Ann B' }

    client.setUser(saved)

    expect(client.isAuthenticated()).toBe(true)
    expect(client.getUser()).toBe(saved)
    expect(client.getSessionRevision?.()).toBe(revision)
  })

  it('logout clears an adopted session', async () => {
    const client = createJWTAuthClient({ storage: createMockStorage() })
    client.setSession({ accessToken: 'token', user })

    await client.logout()

    expect(client.isAuthenticated()).toBe(false)
    expect(client.getUser()).toBeNull()
    expect(client.getAccessToken()).toBeNull()
    expect(client.getState().status).toBe('unauthenticated')
  })

  it.each([
    ['setAccessToken, then setUser', ['token', 'user']],
    ['setUser, then setAccessToken', ['user', 'token']],
  ] as const)(
    'adopts the sign-in pair (%s) immediately while boot initialize() is still in flight',
    async (_order, steps) => {
      // Reproduces the OAuth callback race: boot `initialize()` saw `mol_auth=1`
      // and is awaiting `/me` while `useOAuth` finishes the code exchange and
      // calls `setAccessToken` + `setUser` + `await initialize()`.
      let resolveBootMe!: (value: unknown) => void
      mockFetch.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveBootMe = resolve
          }),
      )
      const prevDocument = (globalThis as { document?: unknown }).document
      ;(globalThis as { document?: { cookie: string } }).document = { cookie: 'mol_auth=1' }
      try {
        const storage = createMockStorage()
        const token = createMockJWT()
        const client = createJWTAuthClient({ storage, autoRefresh: false })

        const bootRestore = client.initialize()
        expect(client.getState().initialized).toBe(false)
        expect(client.getState().status).toBe('loading')

        for (const step of steps) {
          if (step === 'token') client.setAccessToken(token)
          else client.setUser(user)
        }

        // Adopted synchronously without waiting on the in-flight boot `/me`.
        expect(client.isAuthenticated()).toBe(true)
        expect(client.getState().initialized).toBe(true)
        expect(client.getState().status).toBe('authenticated')
        expect(client.getUser()).toBe(user)
        expect(client.getAccessToken()).toBe(token)

        // A subsequent `await client.initialize()` (like `useOAuth` calls) resolves
        // immediately rather than stalling on the stale boot `/me` promise.
        await client.initialize()

        // When the stale boot `/me` finally fails with 401, it must NOT wipe the new session.
        resolveBootMe(createMockResponse({ error: 'expired' }, 401))
        await bootRestore

        expect(client.isAuthenticated()).toBe(true)
        expect(client.getState().status).toBe('authenticated')
        expect(client.getUser()).toBe(user)
        expect(client.getAccessToken()).toBe(token)
        client.destroy()
      } finally {
        if (prevDocument === undefined) delete (globalThis as { document?: unknown }).document
        else (globalThis as { document?: unknown }).document = prevDocument
      }
    },
  )

  it('setSession with an empty accessToken adopts a cookie-only session and clears signOutMarker', async () => {
    const storage = createMockStorage()
    const client = createJWTAuthClient({ storage, autoRefresh: false })
    await client.logout()
    expect(client.isAuthenticated()).toBe(false)

    client.setSession({ accessToken: '', user })

    expect(client.isAuthenticated()).toBe(true)
    expect(client.getState().status).toBe('authenticated')
    expect(client.getState().initialized).toBe(true)
    expect(client.getUser()).toBe(user)
    expect(client.getAccessToken()).toBeNull()
    client.destroy()
  })
})
