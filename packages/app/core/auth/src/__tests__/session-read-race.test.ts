import { afterEach, describe, expect, it, vi } from 'vitest'

import { createJWTAuthClient } from '../client.js'
import type { AuthClient, StorageAdapter, UserProfile } from '../types.js'

const first: UserProfile = { id: 'first', email: 'first@example.test' }
const second: UserProfile = { id: 'second', email: 'second@example.test' }
const clients: AuthClient[] = []

/** A current-user response whose completion is controlled by the consumer. */
function setup(operation: 'validate' | 'initialize') {
  const items = new Map<string, string>()
  const storage: StorageAdapter = {
    getItem: (key) => items.get(key) ?? null,
    setItem: (key, value) => {
      items.set(key, value)
    },
    removeItem: (key) => {
      items.delete(key)
    },
  }
  let resolve!: (response: Response) => void
  let reject!: (error: Error) => void
  const response = new Promise<Response>((done, fail) => {
    resolve = done
    reject = fail
  })
  vi.stubGlobal(
    'fetch',
    vi.fn(() => response),
  )
  vi.stubGlobal('document', { cookie: 'mol_auth=1' })
  const client = createJWTAuthClient({
    storage,
    autoRefresh: false,
    currentUserEndpoint: '/user',
    logoutEndpoint: '',
  })
  clients.push(client)
  if (operation === 'validate') client.setSession({ accessToken: 'first-token', user: first })
  const pending = operation === 'validate' ? client.validateSession!() : client.initialize()
  return { client, storage, pending, resolve, reject }
}

afterEach(() => {
  clients.splice(0).forEach((client) => client.destroy())
  vi.unstubAllGlobals()
})

describe('current-user reads belong to the session that requested them', () => {
  for (const operation of ['validate', 'initialize'] as const) {
    for (const action of ['logout', 'switch', 'same-token-switch', 'replace-token'] as const) {
      it.each([200, 401, 403, 503, 'network'] as const)(
        `${operation}: an old %s answer cannot override ${action}`,
        async (status) => {
          const { client, storage, pending, resolve, reject } = setup(operation)
          if (action === 'logout') await client.logout()
          else if (action === 'replace-token') client.setAccessToken('other-token')
          else
            client.setSession({
              accessToken: action === 'same-token-switch' ? 'first-token' : 'second-token',
              user: second,
            })
          const before = client.getState()
          const persisted = storage.getItem('molecule:auth:user')
          const token = client.getAccessToken()
          const listener = vi.fn()
          const unsubscribe = client.subscribe(listener)
          if (status === 'network') reject(new Error('Network unavailable'))
          else
            resolve(
              Response.json(status === 200 ? { user: first } : { error: 'old answer' }, { status }),
            )
          await pending
          expect(client.getState()).toBe(before)
          expect(storage.getItem('molecule:auth:user')).toBe(persisted)
          expect(client.getAccessToken()).toBe(token)
          expect(listener).not.toHaveBeenCalled()
          unsubscribe()
        },
      )
    }
  }

  it.each([200, 401, 403, 503])('a current validation still classifies %s', async (status) => {
    const { client, storage, pending, resolve } = setup('validate')
    resolve(
      Response.json(status === 200 ? { user: first } : { error: 'current answer' }, { status }),
    )
    await pending
    if (status === 401 || status === 403) {
      expect(client.getState().status).toBe('unauthenticated')
      expect(client.getAccessToken()).toBeNull()
      expect(storage.getItem('molecule:auth:user')).toBeNull()
    } else {
      expect(client.getState().status).toBe(status === 200 ? 'authenticated' : 'unavailable')
      expect(client.getAccessToken()).toBe('first-token')
      expect(client.getUser()).toEqual(first)
    }
  })
})

it('cookie restore applies the configured account envelope without requiring a raw user property', async () => {
  const account = { handle: 'inventory-operator', email: 'operator@example.test' }
  const answer = { account }
  const mapAuthResponse = vi.fn((value: unknown) => ({
    user: (value as typeof answer).account,
  }))
  vi.stubGlobal('document', { cookie: 'mol_auth=1' })
  const fetch = vi.fn(async () => Response.json(answer))
  vi.stubGlobal('fetch', fetch)
  const client = createJWTAuthClient<typeof account>({
    storage: 'memory',
    autoRefresh: false,
    currentUserEndpoint: '/session/account',
    mapAuthResponse,
  })
  try {
    await client.initialize()
    expect(fetch).toHaveBeenCalledOnce()
    expect(mapAuthResponse).toHaveBeenCalledWith(answer)
    expect(client.getState().status).toBe('authenticated')
    expect(client.getUser()).toEqual(account)
    expect(client.getAccessToken()).toBeNull()
  } finally {
    client.destroy()
  }
})

describe('background session checks never revoke an in-flight login or register', () => {
  for (const exchange of ['login', 'register'] as const) {
    it(`validateSession() called while ${exchange}() is in flight skips the probe and preserves the new session`, async () => {
      vi.stubGlobal('document', { cookie: 'mol_auth=1' })
      let resolveExchange!: (response: Response) => void
      const calls: string[] = []
      vi.stubGlobal(
        'fetch',
        vi.fn((input: RequestInfo | URL) => {
          const url = String(input)
          calls.push(url)
          if (url.endsWith('/auth/login') || url.endsWith('/auth/register')) {
            return new Promise<Response>((resolve) => {
              resolveExchange = resolve
            })
          }
          if (url.endsWith('/user')) {
            return Promise.resolve(Response.json({ error: 'Unauthorized' }, { status: 401 }))
          }
          return Promise.resolve(Response.json({}, { status: 200 }))
        }),
      )
      const client = createJWTAuthClient({
        storage: 'memory',
        autoRefresh: false,
        currentUserEndpoint: '/user',
        loginEndpoint: '/auth/login',
        registerEndpoint: '/auth/register',
        logoutEndpoint: '/auth/logout',
      })
      clients.push(client)

      const pending =
        exchange === 'login'
          ? client.login({ email: second.email!, password: 'secret' })
          : client.register({ email: second.email!, password: 'secret' })
      await client.validateSession!()

      resolveExchange(Response.json({ user: second, accessToken: 'new-token' }, { status: 200 }))
      await pending

      expect(client.getState()).toMatchObject({
        status: 'authenticated',
        authenticated: true,
        user: second,
      })
      expect(calls.filter((u) => u.endsWith('/user'))).toHaveLength(0)
      expect(calls.filter((u) => u.endsWith('/auth/logout'))).toHaveLength(0)
    })

    it.each(['validate', 'initialize'] as const)(
      `an earlier %s returning 401 mid-${exchange}() never revokes the new session`,
      async (probe) => {
        vi.stubGlobal('document', { cookie: 'mol_auth=1' })
        let resolveProbe!: (response: Response) => void
        let resolveExchange!: (response: Response) => void
        const calls: string[] = []
        vi.stubGlobal(
          'fetch',
          vi.fn((input: RequestInfo | URL) => {
            const url = String(input)
            calls.push(url)
            if (url.endsWith('/user')) {
              return new Promise<Response>((resolve) => {
                resolveProbe = resolve
              })
            }
            if (url.endsWith('/auth/login') || url.endsWith('/auth/register')) {
              return new Promise<Response>((resolve) => {
                resolveExchange = resolve
              })
            }
            return Promise.resolve(Response.json({}, { status: 200 }))
          }),
        )
        const client = createJWTAuthClient({
          storage: 'memory',
          autoRefresh: false,
          currentUserEndpoint: '/user',
          loginEndpoint: '/auth/login',
          registerEndpoint: '/auth/register',
          logoutEndpoint: '/auth/logout',
        })
        clients.push(client)

        if (probe === 'validate') client.setSession({ accessToken: 'old-token', user: first })
        const probing = probe === 'validate' ? client.validateSession!() : client.initialize()
        const exchanging =
          exchange === 'login'
            ? client.login({ email: second.email!, password: 'secret' })
            : client.register({ email: second.email!, password: 'secret' })

        resolveProbe(Response.json({ error: 'Expired' }, { status: 401 }))
        await probing

        resolveExchange(
          Response.json({ user: second, accessToken: 'fresh-token' }, { status: 200 }),
        )
        await exchanging

        expect(client.getState()).toMatchObject({
          status: 'authenticated',
          authenticated: true,
          user: second,
        })
        expect(client.getAccessToken()).toBe('fresh-token')
        expect(calls.filter((u) => u.endsWith('/auth/logout'))).toHaveLength(0)
      },
    )
  }

  it('still settles initialized when an in-flight initialize() gets 401 during a failed login()', async () => {
    vi.stubGlobal('document', { cookie: 'mol_auth=1' })
    let resolveProbe!: (response: Response) => void
    let resolveLogin!: (response: Response) => void
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL) => {
        const url = String(input)
        if (url.endsWith('/user')) {
          return new Promise<Response>((resolve) => {
            resolveProbe = resolve
          })
        }
        return new Promise<Response>((resolve) => {
          resolveLogin = resolve
        })
      }),
    )
    const client = createJWTAuthClient({
      storage: 'memory',
      autoRefresh: false,
      currentUserEndpoint: '/user',
      loginEndpoint: '/auth/login',
      logoutEndpoint: '/auth/logout',
    })
    clients.push(client)

    const init = client.initialize()
    const attempt = client.login({ email: second.email!, password: 'wrong' }).catch((err) => err)

    resolveProbe(Response.json({ error: 'Expired' }, { status: 401 }))
    await init
    resolveLogin(Response.json({ error: 'Invalid credentials' }, { status: 401 }))
    await attempt

    expect(client.getState()).toMatchObject({
      initialized: true,
      authenticated: false,
      loading: false,
      status: 'unauthenticated',
    })
  })
})
