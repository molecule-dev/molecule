import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { I18nError } from '@molecule/app-i18n'

import {
  createJWTAuthClient,
  createTokenStorage,
  getClient,
  getTokenExpiration,
  getUser,
  isAuthenticated,
  isTokenExpired,
  login,
  logout,
  parseJWT,
  register,
  setClient,
} from '../index.js'
import type { UserProfile } from '../types.js'

/**
 * Mock StorageAdapter for Node environment
 */
const createMockStorage = (): {
  getItem: (key: string) => string | null
  setItem: (key: string, value: string) => void
  removeItem: (key: string) => void
  clear: () => void
  readonly length: number
  key: (i: number) => string | null
} => {
  const store: Record<string, string> = {}
  return {
    getItem: (key: string) => store[key] || null,
    setItem: (key: string, value: string) => {
      store[key] = value
    },
    removeItem: (key: string) => {
      delete store[key]
    },
    clear: () => {
      Object.keys(store).forEach((key) => delete store[key])
    },
    get length() {
      return Object.keys(store).length
    },
    key: (i: number) => Object.keys(store)[i] || null,
  }
}

// Setup before all tests
beforeEach(() => {
  // Intentionally left minimal — no localStorage/sessionStorage stubs needed
})

afterEach(() => {
  vi.unstubAllGlobals()
})

/**
 * Test utilities
 */

const createMockResponse = <T>(
  data: T,
  status = 200,
): Promise<{
  ok: boolean
  status: number
  statusText: string
  headers: Headers
  json: () => Promise<T>
}> => {
  return Promise.resolve({
    ok: status >= 200 && status < 300,
    status,
    statusText: status >= 200 && status < 300 ? 'OK' : 'Error',
    headers: new Headers({ 'content-type': 'application/json' }),
    json: () => Promise.resolve(data),
  })
}

// Create a valid JWT token (header.payload.signature)
const createMockJWT = (payload: Record<string, unknown>): string => {
  const header = btoa(JSON.stringify({ alg: 'HS256', typ: 'JWT' }))
  const payloadB64 = btoa(JSON.stringify(payload))
  const signature = btoa('mock-signature')
  return `${header}.${payloadB64}.${signature}`
}

const mockUser: UserProfile = {
  id: 'user-123',
  email: 'test@example.com',
  name: 'Test User',
  avatar: 'https://example.com/avatar.png',
  roles: ['user'],
  metadata: { verified: true },
}

/**
 * Token Storage Tests
 */
describe('Token Storage', () => {
  describe('createTokenStorage with StorageAdapter', () => {
    it('should create storage with default prefix', () => {
      const adapter = createMockStorage()
      const storage = createTokenStorage(adapter)

      storage.setAccessToken('test-token')
      expect(adapter.getItem('molecule:auth:accessToken')).toBe('test-token')
    })

    it('should create storage with custom prefix', () => {
      const adapter = createMockStorage()
      const storage = createTokenStorage(adapter, 'custom:')

      storage.setAccessToken('test-token')
      expect(adapter.getItem('custom:accessToken')).toBe('test-token')
    })

    it('should get and set access token', () => {
      const adapter = createMockStorage()
      const storage = createTokenStorage(adapter)

      expect(storage.getAccessToken()).toBeNull()
      storage.setAccessToken('access-123')
      expect(storage.getAccessToken()).toBe('access-123')
    })

    it('should clear access token when set to null', () => {
      const adapter = createMockStorage()
      const storage = createTokenStorage(adapter)

      storage.setAccessToken('token')
      expect(storage.getAccessToken()).toBe('token')

      storage.setAccessToken(null)
      expect(storage.getAccessToken()).toBeNull()
    })

    it('should get and set refresh token', () => {
      const adapter = createMockStorage()
      const storage = createTokenStorage(adapter)

      expect(storage.getRefreshToken()).toBeNull()
      storage.setRefreshToken('refresh-456')
      expect(storage.getRefreshToken()).toBe('refresh-456')
    })

    it('should get and set user', () => {
      const adapter = createMockStorage()
      const storage = createTokenStorage(adapter)

      expect(storage.getUser()).toBeNull()
      storage.setUser(mockUser)
      expect(storage.getUser()).toEqual(mockUser)
    })

    it('should clear user when set to null', () => {
      const adapter = createMockStorage()
      const storage = createTokenStorage(adapter)

      storage.setUser(mockUser)
      storage.setUser(null)
      expect(storage.getUser()).toBeNull()
    })

    it('should handle invalid JSON in user storage', () => {
      const adapter = createMockStorage()
      const storage = createTokenStorage(adapter)

      adapter.setItem('molecule:auth:user', 'invalid-json')
      expect(storage.getUser()).toBeNull()
    })

    it('should clear all tokens', () => {
      const adapter = createMockStorage()
      const storage = createTokenStorage(adapter)

      storage.setAccessToken('access')
      storage.setRefreshToken('refresh')
      storage.setUser(mockUser)

      storage.clear()

      expect(storage.getAccessToken()).toBeNull()
      expect(storage.getRefreshToken()).toBeNull()
      expect(storage.getUser()).toBeNull()
    })
  })

  describe('createTokenStorage with separate adapters', () => {
    it('should isolate storage between different adapters', () => {
      const adapter1 = createMockStorage()
      const adapter2 = createMockStorage()
      const storage1 = createTokenStorage(adapter1)
      const storage2 = createTokenStorage(adapter2)

      storage1.setAccessToken('token-1')
      expect(storage1.getAccessToken()).toBe('token-1')
      expect(storage2.getAccessToken()).toBeNull()
    })
  })

  describe('createTokenStorage with memory', () => {
    it('should store tokens in memory', () => {
      const storage = createTokenStorage('memory')

      storage.setAccessToken('memory-token')
      expect(storage.getAccessToken()).toBe('memory-token')
    })

    it('should handle all operations in memory mode', () => {
      const storage = createTokenStorage('memory')

      storage.setAccessToken('access')
      storage.setRefreshToken('refresh')
      storage.setUser(mockUser)

      expect(storage.getAccessToken()).toBe('access')
      expect(storage.getRefreshToken()).toBe('refresh')
      expect(storage.getUser()).toEqual(mockUser)

      storage.clear()

      expect(storage.getAccessToken()).toBeNull()
      expect(storage.getRefreshToken()).toBeNull()
      expect(storage.getUser()).toBeNull()
    })
  })
})

/**
 * JWT Parsing Tests
 */
describe('JWT Utilities', () => {
  describe('parseJWT', () => {
    it('should parse a valid JWT token', () => {
      const payload = { sub: 'user-123', exp: 1234567890 }
      const token = createMockJWT(payload)

      const result = parseJWT(token)
      expect(result).toEqual(payload)
    })

    it('should return null for invalid token format', () => {
      expect(parseJWT('invalid')).toBeNull()
      expect(parseJWT('only.two')).toBeNull()
      expect(parseJWT('')).toBeNull()
    })

    it('should return null for invalid base64', () => {
      expect(parseJWT('a.!!!invalid!!!.c')).toBeNull()
    })

    it('should handle URL-safe base64 characters', () => {
      // Create a token with URL-safe base64 characters
      const payload = { data: 'test+value/with=special' }
      const token = createMockJWT(payload)

      const result = parseJWT(token)
      expect(result).toEqual(payload)
    })
  })

  describe('isTokenExpired', () => {
    it('should return true for expired token', () => {
      const pastTime = Math.floor(Date.now() / 1000) - 3600 // 1 hour ago
      const token = createMockJWT({ exp: pastTime })

      expect(isTokenExpired(token)).toBe(true)
    })

    it('should return false for valid token', () => {
      const futureTime = Math.floor(Date.now() / 1000) + 3600 // 1 hour from now
      const token = createMockJWT({ exp: futureTime })

      expect(isTokenExpired(token)).toBe(false)
    })

    it('should account for buffer seconds', () => {
      const almostExpired = Math.floor(Date.now() / 1000) + 30 // 30 seconds from now
      const token = createMockJWT({ exp: almostExpired })

      expect(isTokenExpired(token, 0)).toBe(false)
      expect(isTokenExpired(token, 60)).toBe(true) // With 60s buffer, considered expired
    })

    it('should return true for token without exp claim', () => {
      const token = createMockJWT({ sub: 'user-123' })
      expect(isTokenExpired(token)).toBe(true)
    })

    it('should return true for invalid token', () => {
      expect(isTokenExpired('invalid-token')).toBe(true)
    })
  })

  describe('getTokenExpiration', () => {
    it('should return expiration time in milliseconds', () => {
      const expTime = 1700000000 // Unix timestamp in seconds
      const token = createMockJWT({ exp: expTime })

      expect(getTokenExpiration(token)).toBe(expTime * 1000)
    })

    it('should return null for token without exp claim', () => {
      const token = createMockJWT({ sub: 'user-123' })
      expect(getTokenExpiration(token)).toBeNull()
    })

    it('should return null for invalid token', () => {
      expect(getTokenExpiration('invalid')).toBeNull()
    })
  })
})

/**
 * JWT Auth Client Tests
 */
describe('JWT Auth Client', () => {
  const mockFetch = vi.fn()

  beforeEach(() => {
    vi.stubGlobal('fetch', mockFetch)
    mockFetch.mockReset()
  })

  describe('createJWTAuthClient', () => {
    it('should create client with default configuration', () => {
      const client = createJWTAuthClient()

      expect(client.getState()).toEqual({
        status: 'unauthenticated',
        initialized: true,
        authenticated: false,
        user: null,
        loading: false,
        error: null,
      })
    })

    it('should create client with custom configuration', () => {
      const client = createJWTAuthClient({
        baseURL: 'https://api.example.com',
        loginEndpoint: '/custom/login',
        storage: createMockStorage(),
        storagePrefix: 'custom:',
      })

      expect(client).toBeDefined()
    })
  })

  describe('an API with its own auth envelope', () => {
    it('shapes the request, reads the answer, and sends the token with the configured scheme', async () => {
      const token = createMockJWT({ sub: 'u1', exp: Math.floor(Date.now() / 1000) + 3600 })
      mockFetch
        .mockImplementationOnce(() =>
          createMockResponse({ user: { email: 'a@b.c', username: 'ann', token } }),
        )
        .mockImplementation(() => createMockResponse({}))
      const client = createJWTAuthClient({
        authScheme: 'Token',
        requestBody: (_kind, payload) => ({ user: payload }),
        mapAuthResponse: (data) => {
          const user = (data as { user: { token: string; username: string; email: string } }).user
          return { accessToken: user.token, user: { id: user.username, email: user.email } }
        },
      })

      await client.login({ email: 'a@b.c', password: 'pw' })

      expect(JSON.parse(mockFetch.mock.calls[0][1].body)).toEqual({
        user: { email: 'a@b.c', password: 'pw' },
      })
      expect(client.isAuthenticated()).toBe(true)
      expect(client.getUser()).toMatchObject({ email: 'a@b.c' })
      // logout() here is incidental cleanup; a rejection is not this test's subject
      // (the Authorization header assertions below are), so it is intentionally ignored.
      await client.logout().catch((_error) => {})
      const sent = mockFetch.mock.calls.slice(1).find((c) => c[1]?.headers?.Authorization)
      expect(sent?.[1].headers.Authorization).toBe(`Token ${token}`)
    })
  })

  describe('getState', () => {
    it('should return current auth state', () => {
      const client = createJWTAuthClient()
      const state = client.getState()

      expect(state.initialized).toBe(true)
      expect(state.authenticated).toBe(false)
      expect(state.user).toBeNull()
      expect(state.loading).toBe(false)
      expect(state.error).toBeNull()
    })
  })

  describe('isAuthenticated', () => {
    it('should return false when not authenticated', () => {
      const client = createJWTAuthClient()
      expect(client.isAuthenticated()).toBe(false)
    })

    it('should return true after successful login', async () => {
      mockFetch.mockImplementation(() =>
        createMockResponse({
          user: mockUser,
          accessToken: createMockJWT({
            sub: mockUser.id,
            exp: Math.floor(Date.now() / 1000) + 3600,
          }),
        }),
      )

      const client = createJWTAuthClient()
      await client.login({ email: 'test@example.com', password: 'password' })

      expect(client.isAuthenticated()).toBe(true)
    })
  })

  describe('getUser', () => {
    it('should return null when not authenticated', () => {
      const client = createJWTAuthClient()
      expect(client.getUser()).toBeNull()
    })

    it('should return user after login', async () => {
      mockFetch.mockImplementation(() =>
        createMockResponse({
          user: mockUser,
          accessToken: createMockJWT({
            sub: mockUser.id,
            exp: Math.floor(Date.now() / 1000) + 3600,
          }),
        }),
      )

      const client = createJWTAuthClient()
      await client.login({ email: 'test@example.com', password: 'password' })

      expect(client.getUser()).toEqual(mockUser)
    })
  })

  describe('getAccessToken', () => {
    it('should return null when no token stored', () => {
      const client = createJWTAuthClient()
      expect(client.getAccessToken()).toBeNull()
    })

    it('should return access token after login', async () => {
      const accessToken = createMockJWT({
        sub: mockUser.id,
        exp: Math.floor(Date.now() / 1000) + 3600,
      })
      mockFetch.mockImplementation(() =>
        createMockResponse({
          user: mockUser,
          accessToken,
        }),
      )

      const client = createJWTAuthClient()
      await client.login({ email: 'test@example.com', password: 'password' })

      expect(client.getAccessToken()).toBe(accessToken)
    })
  })

  describe('getRefreshToken', () => {
    it('should return null when no refresh token stored', () => {
      const client = createJWTAuthClient()
      expect(client.getRefreshToken()).toBeNull()
    })

    it('should return refresh token after login', async () => {
      const refreshToken = 'refresh-token-123'
      mockFetch.mockImplementation(() =>
        createMockResponse({
          user: mockUser,
          accessToken: createMockJWT({
            sub: mockUser.id,
            exp: Math.floor(Date.now() / 1000) + 3600,
          }),
          refreshToken,
        }),
      )

      const client = createJWTAuthClient()
      await client.login({ email: 'test@example.com', password: 'password' })

      expect(client.getRefreshToken()).toBe(refreshToken)
    })
  })

  describe('login', () => {
    it('should successfully login and update state', async () => {
      const accessToken = createMockJWT({
        sub: mockUser.id,
        exp: Math.floor(Date.now() / 1000) + 3600,
      })
      mockFetch.mockImplementation(() =>
        createMockResponse({
          user: mockUser,
          accessToken,
          refreshToken: 'refresh-123',
          expiresAt: Date.now() + 3600000,
        }),
      )

      const client = createJWTAuthClient()
      const result = await client.login({ email: 'test@example.com', password: 'password' })

      expect(result.user).toEqual(mockUser)
      expect(result.accessToken).toBe(accessToken)
      expect(client.isAuthenticated()).toBe(true)
      expect(client.getUser()).toEqual(mockUser)
    })

    it('should send credentials to login endpoint', async () => {
      mockFetch.mockImplementation(() =>
        createMockResponse({
          user: mockUser,
          accessToken: createMockJWT({
            sub: mockUser.id,
            exp: Math.floor(Date.now() / 1000) + 3600,
          }),
        }),
      )

      const client = createJWTAuthClient({ baseURL: 'https://api.example.com' })
      await client.login({ email: 'test@example.com', password: 'password123', remember: true })

      expect(mockFetch).toHaveBeenCalledWith(
        'https://api.example.com/auth/login',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({
            email: 'test@example.com',
            password: 'password123',
            remember: true,
          }),
          headers: expect.objectContaining({
            'Content-Type': 'application/json',
          }),
        }),
      )
    })

    it('should use custom login endpoint', async () => {
      mockFetch.mockImplementation(() =>
        createMockResponse({
          user: mockUser,
          accessToken: createMockJWT({
            sub: mockUser.id,
            exp: Math.floor(Date.now() / 1000) + 3600,
          }),
        }),
      )

      const client = createJWTAuthClient({ loginEndpoint: '/custom/signin' })
      await client.login({ email: 'test@example.com', password: 'password' })

      expect(mockFetch).toHaveBeenCalledWith('/custom/signin', expect.any(Object))
    })

    it('should set loading state during login', async () => {
      mockFetch.mockImplementation(() => {
        return new Promise((resolve) => {
          setTimeout(() => {
            resolve(
              createMockResponse({
                user: mockUser,
                accessToken: createMockJWT({
                  sub: mockUser.id,
                  exp: Math.floor(Date.now() / 1000) + 3600,
                }),
              }),
            )
          }, 10)
        })
      })

      const client = createJWTAuthClient()

      const loginPromise = client.login({ email: 'test@example.com', password: 'password' })

      // Should be loading
      expect(client.getState().loading).toBe(true)

      await loginPromise

      // Should not be loading after completion
      expect(client.getState().loading).toBe(false)
    })

    it('should emit login event on success', async () => {
      mockFetch.mockImplementation(() =>
        createMockResponse({
          user: mockUser,
          accessToken: createMockJWT({
            sub: mockUser.id,
            exp: Math.floor(Date.now() / 1000) + 3600,
          }),
        }),
      )

      const client = createJWTAuthClient()
      const eventHandler = vi.fn()
      client.addEventListener(eventHandler)

      await client.login({ email: 'test@example.com', password: 'password' })

      expect(eventHandler).toHaveBeenCalledWith({ type: 'login', user: mockUser })
    })

    it('should handle login failure', async () => {
      mockFetch.mockImplementation(() => createMockResponse({ error: 'Invalid credentials' }, 401))

      const client = createJWTAuthClient()

      await expect(client.login({ email: 'test@example.com', password: 'wrong' })).rejects.toThrow()

      expect(client.isAuthenticated()).toBe(false)
      expect(client.getState().error).toBeTruthy()
    })

    it('should throw I18nError with auth.error.requestFailed key on failed API response', async () => {
      mockFetch.mockImplementation(() => createMockResponse({ error: 'Invalid credentials' }, 401))

      const client = createJWTAuthClient()

      const error = await client
        .login({ email: 'test@example.com', password: 'wrong' })
        .catch((e: unknown) => e)
      expect(error).toBeInstanceOf(I18nError)
      expect((error as I18nError).i18nKey).toBe('auth.error.requestFailed')
      expect((error as I18nError).message).toBe('Invalid credentials')
    })

    it('should use errorKey from response body when present', async () => {
      mockFetch.mockImplementation(() =>
        createMockResponse(
          { errorKey: 'auth.error.invalidCredentials', error: 'Bad password' },
          401,
        ),
      )

      const client = createJWTAuthClient()

      const error = await client
        .login({ email: 'test@example.com', password: 'wrong' })
        .catch((e: unknown) => e)
      expect(error).toBeInstanceOf(I18nError)
      expect((error as I18nError).i18nKey).toBe('auth.error.invalidCredentials')
      expect((error as I18nError).message).toBe('Bad password')
    })

    it('should emit error event on login failure', async () => {
      mockFetch.mockImplementation(() => createMockResponse({ error: 'Invalid credentials' }, 401))

      const client = createJWTAuthClient()
      const eventHandler = vi.fn()
      client.addEventListener(eventHandler)

      try {
        await client.login({ email: 'test@example.com', password: 'wrong' })
      } catch (_error) {
        // Expected — the test only checks the emitted event, not the thrown error
      }

      expect(eventHandler).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }))
    })
  })

  describe('logout', () => {
    it('should clear auth state on logout', async () => {
      // First login
      mockFetch.mockImplementation(() =>
        createMockResponse({
          user: mockUser,
          accessToken: createMockJWT({
            sub: mockUser.id,
            exp: Math.floor(Date.now() / 1000) + 3600,
          }),
        }),
      )

      const client = createJWTAuthClient()
      await client.login({ email: 'test@example.com', password: 'password' })
      expect(client.isAuthenticated()).toBe(true)

      // Then logout
      mockFetch.mockImplementation(() => createMockResponse({}))
      await client.logout()

      expect(client.isAuthenticated()).toBe(false)
      expect(client.getUser()).toBeNull()
      expect(client.getAccessToken()).toBeNull()
      expect(client.getRefreshToken()).toBeNull()
    })

    it('should call logout endpoint', async () => {
      // Setup authenticated state
      const accessToken = createMockJWT({
        sub: mockUser.id,
        exp: Math.floor(Date.now() / 1000) + 3600,
      })
      mockFetch.mockImplementation(() =>
        createMockResponse({
          user: mockUser,
          accessToken,
        }),
      )

      const client = createJWTAuthClient({ baseURL: 'https://api.example.com' })
      await client.login({ email: 'test@example.com', password: 'password' })
      mockFetch.mockReset()
      mockFetch.mockImplementation(() => createMockResponse({}))

      await client.logout()

      expect(mockFetch).toHaveBeenCalledWith(
        'https://api.example.com/users/logout',
        expect.objectContaining({
          method: 'POST',
          headers: expect.objectContaining({
            Authorization: `Bearer ${accessToken}`,
          }),
        }),
      )
    })

    it('[M1-1] calls the logout endpoint with credentials so the httpOnly cookie is cleared', async () => {
      const accessToken = createMockJWT({
        sub: mockUser.id,
        exp: Math.floor(Date.now() / 1000) + 3600,
      })
      mockFetch.mockImplementation(() => createMockResponse({ user: mockUser, accessToken }))
      const client = createJWTAuthClient({ baseURL: 'https://api.example.com' })
      await client.login({ email: 'test@example.com', password: 'password' })
      mockFetch.mockReset()
      mockFetch.mockImplementation(() => createMockResponse({}))

      await client.logout()

      const call = mockFetch.mock.calls.find((c) => String(c[0]).includes('/users/logout'))
      expect(call, 'logout() should POST the logout endpoint').toBeTruthy()
      expect((call?.[1] as RequestInit | undefined)?.credentials).toBe('include')
    })

    it('[M1-1] a failed cookie restore (401) clears the stale mol_auth hint', async () => {
      // Stale hint regression: the hint survives a server-side session
      // expiry (or a DB reset), so every subsequent load re-fired a
      // guaranteed-401 probe — console noise on every public page. The
      // restore must clear the hint when the probe 401s; the next real
      // login re-sets it alongside the fresh cookie.
      ;(globalThis as { document?: { cookie: string } }).document = { cookie: 'mol_auth=1' }
      mockFetch.mockImplementation(() => createMockResponse({ error: 'Unauthorized' }, 401))
      const client = createJWTAuthClient({
        baseURL: 'https://api.example.com',
        autoRefresh: false,
      })
      try {
        await client.initialize()
        expect(client.isAuthenticated()).toBe(false)
        const cookie = (globalThis as { document?: { cookie: string } }).document?.cookie
        expect(cookie).not.toContain('mol_auth=1')

        // and the skip-gate works: no further probe without the hint
        mockFetch.mockClear()
        const client2 = createJWTAuthClient({
          baseURL: 'https://api.example.com',
          autoRefresh: false,
        })
        await client2.initialize()
        expect(mockFetch.mock.calls.filter((c) => String(c[0]).includes('/users/me'))).toHaveLength(
          0,
        )
      } finally {
        delete (globalThis as { document?: unknown }).document
      }
    })

    it('[m159] a 404 from the current-user route KEEPS the mol_auth hint for a later load', async () => {
      // A 404 means `currentUserEndpoint` is misconfigured, not that the cookie
      // is dead. Dropping the hint here would stop every later load from even
      // trying to restore — the session could never come back once the route is
      // fixed, without a fresh login.
      ;(globalThis as { document?: { cookie: string } }).document = { cookie: 'mol_auth=1' }
      mockFetch.mockImplementation(() =>
        createMockResponse({ errors: { route: ['not found'] } }, 404),
      )
      const client = createJWTAuthClient({
        baseURL: 'https://api.example.com',
        autoRefresh: false,
      })
      try {
        await client.initialize()
        expect(client.isAuthenticated()).toBe(false)
        const cookie = (globalThis as { document?: { cookie: string } }).document?.cookie
        expect(cookie).toContain('mol_auth=1')
      } finally {
        delete (globalThis as { document?: unknown }).document
      }
    })

    it('[M1-1] logs out server-side after a cookie-restored session (no in-memory token)', async () => {
      // Regression: after a reload the in-memory bearer token is gone but the
      // session is restored from the httpOnly cookie (authenticated, no token).
      // logout() must STILL hit the server — guarding on the in-memory token
      // alone left the httpOnly cookie alive, so a reloaded user could never
      // actually sign out (every "logged out" assertion failed thereafter).
      ;(globalThis as { document?: { cookie: string } }).document = { cookie: 'mol_auth=1' }
      mockFetch.mockImplementation(() => createMockResponse({ user: mockUser }))
      const client = createJWTAuthClient({
        baseURL: 'https://api.example.com',
        autoRefresh: false,
      })
      try {
        await client.initialize()
        expect(client.isAuthenticated()).toBe(true)
        expect(client.getAccessToken()).toBeNull() // restored from cookie, no bearer

        mockFetch.mockClear()
        mockFetch.mockImplementation(() => createMockResponse({}))
        await client.logout()

        const call = mockFetch.mock.calls.find((c) => String(c[0]).includes('/users/logout'))
        expect(call, 'logout() must POST the logout endpoint to clear the cookie').toBeTruthy()
        expect((call?.[1] as RequestInit | undefined)?.credentials).toBe('include')
        expect(client.isAuthenticated()).toBe(false)
      } finally {
        delete (globalThis as { document?: unknown }).document
      }
    })

    it('should emit logout event', async () => {
      mockFetch.mockImplementation(() =>
        createMockResponse({
          user: mockUser,
          accessToken: createMockJWT({
            sub: mockUser.id,
            exp: Math.floor(Date.now() / 1000) + 3600,
          }),
        }),
      )

      const client = createJWTAuthClient()
      await client.login({ email: 'test@example.com', password: 'password' })

      const eventHandler = vi.fn()
      client.addEventListener(eventHandler)

      mockFetch.mockImplementation(() => createMockResponse({}))
      await client.logout()

      expect(eventHandler).toHaveBeenCalledWith({ type: 'logout' })
    })

    it('should complete even if logout endpoint fails', async () => {
      mockFetch.mockImplementation(() =>
        createMockResponse({
          user: mockUser,
          accessToken: createMockJWT({
            sub: mockUser.id,
            exp: Math.floor(Date.now() / 1000) + 3600,
          }),
        }),
      )

      const client = createJWTAuthClient()
      await client.login({ email: 'test@example.com', password: 'password' })

      // Make logout endpoint fail
      mockFetch.mockImplementation(() => createMockResponse({ error: 'Server error' }, 500))

      await client.logout()

      // Should still be logged out locally
      expect(client.isAuthenticated()).toBe(false)
    })

    describe('session hint cookie cleanup across dual cookie jars', () => {
      interface DualJarOptions {
        secureContext?: boolean
        thirdPartyBlocked?: boolean
        blockReads?: boolean
        blockWrites?: boolean
        throwOnPlainWrite?: boolean
        throwOnPartitionedWrite?: boolean
        rejectPartitioned?: boolean
        initialPlain?: Record<string, string>
        initialPartitioned?: Record<string, string>
      }

      const createDualJarDocument = (options: DualJarOptions = {}) => {
        const secureContext = options.secureContext ?? true
        const plain = new Map<string, string>(Object.entries(options.initialPlain ?? {}))
        const partitioned = new Map<string, string>(
          Object.entries(options.initialPartitioned ?? {}),
        )
        const writes: string[] = []

        const doc = {
          get cookie(): string {
            if (options.blockReads) {
              throw new DOMException('The operation is insecure.', 'SecurityError')
            }
            const entries: string[] = []
            if (!options.thirdPartyBlocked) {
              for (const [k, v] of plain.entries()) entries.push(`${k}=${v}`)
            }
            if (secureContext) {
              for (const [k, v] of partitioned.entries()) entries.push(`${k}=${v}`)
            }
            return entries.join('; ')
          },
          set cookie(raw: string) {
            writes.push(raw)
            if (options.blockWrites) {
              throw new DOMException('The operation is insecure.', 'SecurityError')
            }
            const parts = raw.split(';').map((part) => part.trim())
            const [pair = '', ...attrs] = parts
            const eq = pair.indexOf('=')
            if (eq <= 0) return
            const name = pair.slice(0, eq).trim()
            const value = pair.slice(eq + 1).trim()

            let isSecure = false
            let isPartitioned = false
            let maxAge: number | undefined
            let path = '/'

            for (const attr of attrs) {
              const lower = attr.toLowerCase()
              if (lower === 'secure') isSecure = true
              else if (lower === 'partitioned') isPartitioned = true
              else if (lower.startsWith('max-age=')) maxAge = Number(attr.slice('max-age='.length))
              else if (lower.startsWith('path=')) path = attr.slice('path='.length)
            }

            if (isPartitioned && options.throwOnPartitionedWrite) {
              throw new TypeError('Partitioned cookies are not supported')
            }
            if (!isPartitioned && options.throwOnPlainWrite) {
              throw new TypeError('Unpartitioned cookie write denied')
            }
            if (isPartitioned && options.rejectPartitioned) return
            if ((isSecure || isPartitioned) && !secureContext) return
            if (isPartitioned && !isSecure) return
            if (!isPartitioned && options.thirdPartyBlocked) return
            if (path !== '/') return

            const target = isPartitioned ? partitioned : plain
            if (maxAge !== undefined && maxAge <= 0) {
              target.delete(name)
            } else {
              target.set(name, value)
            }
          },
        }

        return { doc, plain, partitioned, writes }
      }

      const installBrowser = (
        doc: { cookie: string } | undefined,
        frame: 'top' | 'iframe' | 'none' = 'top',
      ) => {
        if (doc === undefined) {
          delete (globalThis as { document?: unknown }).document
        } else {
          ;(globalThis as { document?: { cookie: string } }).document = doc
        }
        if (frame === 'none') {
          delete (globalThis as { window?: unknown }).window
        } else if (frame === 'iframe') {
          ;(globalThis as { window?: unknown }).window = { self: {}, top: {} }
        } else {
          const shared = {}
          ;(globalThis as { window?: unknown }).window = { self: shared, top: shared }
        }
      }

      const uninstallBrowser = () => {
        delete (globalThis as { document?: unknown }).document
        delete (globalThis as { window?: unknown }).window
      }

      const validToken = () =>
        createMockJWT({
          sub: mockUser.id,
          exp: Math.floor(Date.now() / 1000) + 3600,
        })

      it.each([
        {
          label: 'cross-site iframe with partitioned cookie (third-party cookies blocked)',
          frame: 'iframe' as const,
          jarOptions: {
            secureContext: true,
            thirdPartyBlocked: true,
            initialPartitioned: { mol_auth: '1' },
          },
        },
        {
          label: 'top-level localhost with MOL_CROSS_SITE_COOKIES=1 (server set partitioned jar)',
          frame: 'top' as const,
          jarOptions: {
            secureContext: true,
            initialPartitioned: { mol_auth: '1' },
          },
        },
        {
          label: 'top-level HTTPS production (server set plain Secure Lax cookie)',
          frame: 'top' as const,
          jarOptions: {
            secureContext: true,
            initialPlain: { mol_auth: '1' },
          },
        },
        {
          label: 'plain HTTP non-localhost (Secure/Partitioned writes ignored by browser)',
          frame: 'top' as const,
          jarOptions: {
            secureContext: false,
            initialPlain: { mol_auth: '1' },
          },
        },
        {
          label: 'same-site iframe with plain Lax cookie',
          frame: 'iframe' as const,
          jarOptions: {
            secureContext: true,
            initialPlain: { mol_auth: '1' },
          },
        },
        {
          label: 'mixed jars (both plain and partitioned mol_auth cookies present)',
          frame: 'top' as const,
          jarOptions: {
            secureContext: true,
            initialPlain: { mol_auth: '1' },
            initialPartitioned: { mol_auth: '1' },
          },
        },
      ])('clears mol_auth and skips reload restore in $label', async ({ frame, jarOptions }) => {
        const jar = createDualJarDocument(jarOptions)
        installBrowser(jar.doc, frame)
        try {
          // Login, restore from cookie, then logout and reload into a fresh memory client.
          mockFetch.mockImplementation((url: string) => {
            if (url.includes('/auth/login')) {
              return createMockResponse({ user: mockUser, accessToken: validToken() })
            }
            if (url.includes('/users/me')) {
              return createMockResponse({ user: mockUser })
            }
            return createMockResponse({ success: true })
          })

          const first = createJWTAuthClient({ storage: 'memory', autoRefresh: false })
          await first.login({ email: 'test@example.com', password: 'password' })
          expect(first.isAuthenticated()).toBe(true)

          // Fresh memory client restores cleanly from the active cookie jar.
          const restored = createJWTAuthClient({ storage: 'memory', autoRefresh: false })
          await restored.initialize()
          expect(restored.isAuthenticated()).toBe(true)
          expect(restored.getUser()).toEqual(mockUser)

          // Logout clears every accessible jar synchronously before the reload.
          mockFetch.mockClear()
          await restored.logout()

          expect(jar.plain.has('mol_auth')).toBe(false)
          expect(jar.partitioned.has('mol_auth')).toBe(false)
          expect(jar.doc.cookie).toBe('')
          expect(jar.writes).toContain('mol_auth=; Max-Age=0; path=/')
          expect(jar.writes).toContain(
            'mol_auth=; Max-Age=0; path=/; Secure; SameSite=None; Partitioned',
          )

          // Immediate reload into a fresh memory client sends zero /users/me probes.
          mockFetch.mockClear()
          const reloaded = createJWTAuthClient({ storage: 'memory', autoRefresh: false })
          await reloaded.initialize()
          expect(reloaded.getState()).toMatchObject({
            initialized: true,
            authenticated: false,
            status: 'unauthenticated',
            user: null,
          })
          expect(mockFetch).not.toHaveBeenCalled()
        } finally {
          uninstallBrowser()
        }
      })

      it('survives immediate reload before the server logout POST completes (top-level partitioned jar)', async () => {
        const jar = createDualJarDocument({
          secureContext: true,
          initialPartitioned: { mol_auth: '1' },
        })
        installBrowser(jar.doc, 'top')
        let resolveLogout!: (res: Response) => void
        try {
          mockFetch.mockImplementation((url: string) => {
            if (url.includes('/users/me')) return createMockResponse({ user: mockUser })
            return new Promise<Response>((resolve) => {
              resolveLogout = resolve
            })
          })

          const client = createJWTAuthClient({ storage: 'memory', autoRefresh: false })
          await client.initialize()
          expect(client.isAuthenticated()).toBe(true)

          // Start logout without awaiting its network round trip (simulates immediate navigation).
          const pendingLogout = client.logout()

          expect(client.isAuthenticated()).toBe(false)
          expect(jar.plain.has('mol_auth')).toBe(false)
          expect(jar.partitioned.has('mol_auth')).toBe(false)

          // Fresh memory client on immediate reload makes zero /users/me requests.
          const afterReloadFetch = vi.fn(() => createMockResponse({ error: 'Unauthorized' }, 401))
          global.fetch = afterReloadFetch
          const reloaded = createJWTAuthClient({ storage: 'memory', autoRefresh: false })
          await reloaded.initialize()
          expect(reloaded.getState().status).toBe('unauthenticated')
          expect(afterReloadFetch).not.toHaveBeenCalled()

          resolveLogout(await createMockResponse({ success: true }))
          await pendingLogout
        } finally {
          global.fetch = mockFetch
          uninstallBrowser()
        }
      })

      it('handles blocked document.cookie access and partial write failures without throwing', async () => {
        // 1. Both reads and writes denied by opaque/sandboxed context.
        const blocked = createDualJarDocument({ blockReads: true, blockWrites: true })
        installBrowser(blocked.doc, 'iframe')
        try {
          const hintClient = createJWTAuthClient({ storage: 'memory', autoRefresh: false })
          await expect(hintClient.initialize()).resolves.toBeUndefined()
          expect(hintClient.getState().status).toBe('unauthenticated')
          expect(mockFetch).not.toHaveBeenCalled()

          // Explicit cookieRestore: 'always' still probes even when document.cookie reads throw.
          mockFetch.mockImplementation(() => createMockResponse({ user: mockUser }))
          const alwaysClient = createJWTAuthClient({
            storage: 'memory',
            autoRefresh: false,
            cookieRestore: 'always',
          })
          await alwaysClient.initialize()
          expect(alwaysClient.isAuthenticated()).toBe(true)
          mockFetch.mockImplementation(() => createMockResponse({ success: true }))
          await expect(alwaysClient.logout()).resolves.toBeUndefined()
          expect(alwaysClient.getState().status).toBe('unauthenticated')
        } finally {
          uninstallBrowser()
        }

        // 2. Strict engine throwing on Partitioned write still clears the plain jar.
        const strictPartitioned = createDualJarDocument({
          secureContext: true,
          throwOnPartitionedWrite: true,
          initialPlain: { mol_auth: '1' },
        })
        installBrowser(strictPartitioned.doc, 'top')
        try {
          mockFetch.mockImplementation(() => createMockResponse({ user: mockUser }))
          const client = createJWTAuthClient({ storage: 'memory', autoRefresh: false })
          await client.initialize()
          expect(client.isAuthenticated()).toBe(true)
          mockFetch.mockImplementation(() => createMockResponse({ success: true }))
          await expect(client.logout()).resolves.toBeUndefined()
          expect(strictPartitioned.plain.has('mol_auth')).toBe(false)
        } finally {
          uninstallBrowser()
        }

        // 3. Context throwing on unpartitioned write still clears the partitioned jar.
        const strictPlain = createDualJarDocument({
          secureContext: true,
          throwOnPlainWrite: true,
          initialPartitioned: { mol_auth: '1' },
        })
        installBrowser(strictPlain.doc, 'iframe')
        try {
          mockFetch.mockImplementation(() => createMockResponse({ user: mockUser }))
          const client = createJWTAuthClient({ storage: 'memory', autoRefresh: false })
          await client.initialize()
          expect(client.isAuthenticated()).toBe(true)
          mockFetch.mockImplementation(() => createMockResponse({ success: true }))
          await expect(client.logout()).resolves.toBeUndefined()
          expect(strictPlain.partitioned.has('mol_auth')).toBe(false)
        } finally {
          uninstallBrowser()
        }
      })

      it('preserves SSR safety when document is undefined', async () => {
        installBrowser(undefined, 'none')
        const hintClient = createJWTAuthClient({ storage: 'memory', autoRefresh: false })
        await expect(hintClient.initialize()).resolves.toBeUndefined()
        expect(hintClient.getState().status).toBe('unauthenticated')
        await expect(hintClient.logout()).resolves.toBeUndefined()
        expect(mockFetch).not.toHaveBeenCalled()

        mockFetch.mockImplementation(() => createMockResponse({ user: mockUser }))
        const alwaysClient = createJWTAuthClient({
          storage: 'memory',
          autoRefresh: false,
          cookieRestore: 'always',
        })
        await alwaysClient.initialize()
        expect(alwaysClient.isAuthenticated()).toBe(true)
      })

      it('supports re-login after logout and discards late responses across both jars', async () => {
        const jar = createDualJarDocument({
          secureContext: true,
          initialPartitioned: { mol_auth: '1' },
        })
        installBrowser(jar.doc, 'top')
        try {
          // 1. Re-login after logout restores cleanly on a fresh client.
          mockFetch.mockImplementation((url: string) => {
            if (url.includes('/users/me')) return createMockResponse({ user: mockUser })
            if (url.includes('/auth/login')) {
              jar.partitioned.set('mol_auth', '1')
              return createMockResponse({ user: mockUser, accessToken: validToken() })
            }
            return createMockResponse({ success: true })
          })
          const client = createJWTAuthClient({ storage: 'memory', autoRefresh: false })
          await client.initialize()
          await client.logout()
          expect(jar.partitioned.has('mol_auth')).toBe(false)

          await client.login({ email: 'test@example.com', password: 'password' })
          expect(client.isAuthenticated()).toBe(true)
          expect(jar.partitioned.get('mol_auth')).toBe('1')

          const afterReLogin = createJWTAuthClient({ storage: 'memory', autoRefresh: false })
          await afterReLogin.initialize()
          expect(afterReLogin.isAuthenticated()).toBe(true)

          // 2. A late login response arriving after logout clears both jars and cannot resurrect session.
          let resolveLateLogin!: (res: Response) => void
          mockFetch.mockImplementation((url: string) => {
            if (url.includes('/auth/login')) {
              return new Promise<Response>((resolve) => {
                resolveLateLogin = resolve
              })
            }
            return createMockResponse({ success: true })
          })

          const raceClient = createJWTAuthClient({ storage: 'memory', autoRefresh: false })
          await raceClient.initialize()
          const pendingLogin = raceClient.login({ email: 'test@example.com', password: 'password' })
          await raceClient.logout()

          // Late response arrives and simulates the server re-setting both hint jars.
          jar.plain.set('mol_auth', '1')
          jar.partitioned.set('mol_auth', '1')
          resolveLateLogin(await createMockResponse({ user: mockUser, accessToken: validToken() }))
          await pendingLogin
          await Promise.resolve()

          expect(raceClient.isAuthenticated()).toBe(false)
          expect(jar.plain.has('mol_auth')).toBe(false)
          expect(jar.partitioned.has('mol_auth')).toBe(false)

          mockFetch.mockClear()
          const freshAfterRace = createJWTAuthClient({ storage: 'memory', autoRefresh: false })
          await freshAfterRace.initialize()
          expect(freshAfterRace.getState().status).toBe('unauthenticated')
          expect(mockFetch).not.toHaveBeenCalled()
        } finally {
          uninstallBrowser()
        }
      })

      it.each([
        { status: 401, rejections: undefined },
        { status: 403, rejections: undefined },
        { status: 410, rejections: [410] },
      ])(
        'clears both plain and partitioned jars on rejected restore ($status)',
        async ({ status, rejections }) => {
          const jar = createDualJarDocument({
            secureContext: true,
            initialPlain: { mol_auth: '1' },
            initialPartitioned: { mol_auth: '1' },
          })
          installBrowser(jar.doc, 'top')
          try {
            mockFetch.mockImplementation(() => createMockResponse({ error: 'Rejected' }, status))
            const client = createJWTAuthClient({
              storage: 'memory',
              autoRefresh: false,
              ...(rejections ? { currentUserRejectionStatuses: rejections } : {}),
            })
            await client.initialize()

            expect(client.getState().status).toBe('unauthenticated')
            expect(jar.plain.has('mol_auth')).toBe(false)
            expect(jar.partitioned.has('mol_auth')).toBe(false)

            mockFetch.mockClear()
            const reloaded = createJWTAuthClient({ storage: 'memory', autoRefresh: false })
            await reloaded.initialize()
            expect(mockFetch).not.toHaveBeenCalled()
          } finally {
            uninstallBrowser()
          }
        },
      )

      it.each([404, 503, 'network'] as const)(
        'retains both jars and stays retryable on transient restore error (%s)',
        async (failure) => {
          const jar = createDualJarDocument({
            secureContext: true,
            initialPlain: { mol_auth: '1' },
            initialPartitioned: { mol_auth: '1' },
          })
          installBrowser(jar.doc, 'top')
          try {
            mockFetch.mockImplementationOnce(() => {
              if (failure === 'network') return Promise.reject(new TypeError('Network down'))
              return createMockResponse({ error: 'Unavailable' }, failure)
            })
            mockFetch.mockImplementationOnce(() => createMockResponse({ user: mockUser }))

            const client = createJWTAuthClient({ storage: 'memory', autoRefresh: false })
            await client.initialize()

            expect(client.getState().status).toBe('unavailable')
            expect(jar.plain.get('mol_auth')).toBe('1')
            expect(jar.partitioned.get('mol_auth')).toBe('1')

            await client.validateSession!()
            expect(client.getState()).toMatchObject({
              status: 'authenticated',
              authenticated: true,
              user: mockUser,
            })
          } finally {
            uninstallBrowser()
          }
        },
      )
    })
  })

  describe('register', () => {
    it('should successfully register and authenticate', async () => {
      const accessToken = createMockJWT({
        sub: mockUser.id,
        exp: Math.floor(Date.now() / 1000) + 3600,
      })
      mockFetch.mockImplementation(() =>
        createMockResponse({
          user: mockUser,
          accessToken,
          refreshToken: 'refresh-123',
        }),
      )

      const client = createJWTAuthClient()
      const result = await client.register({
        email: 'new@example.com',
        password: 'password123',
        name: 'New User',
      })

      expect(result.user).toEqual(mockUser)
      expect(client.isAuthenticated()).toBe(true)
    })

    it('should send registration data to register endpoint', async () => {
      mockFetch.mockImplementation(() =>
        createMockResponse({
          user: mockUser,
          accessToken: createMockJWT({
            sub: mockUser.id,
            exp: Math.floor(Date.now() / 1000) + 3600,
          }),
        }),
      )

      const client = createJWTAuthClient({ baseURL: 'https://api.example.com' })
      await client.register({
        email: 'new@example.com',
        password: 'password123',
        name: 'New User',
        metadata: { referral: 'friend' },
      })

      expect(mockFetch).toHaveBeenCalledWith(
        'https://api.example.com/auth/register',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({
            email: 'new@example.com',
            password: 'password123',
            name: 'New User',
            metadata: { referral: 'friend' },
          }),
        }),
      )
    })

    it('should emit register event on success', async () => {
      mockFetch.mockImplementation(() =>
        createMockResponse({
          user: mockUser,
          accessToken: createMockJWT({
            sub: mockUser.id,
            exp: Math.floor(Date.now() / 1000) + 3600,
          }),
        }),
      )

      const client = createJWTAuthClient()
      const eventHandler = vi.fn()
      client.addEventListener(eventHandler)

      await client.register({ email: 'new@example.com', password: 'password123' })

      expect(eventHandler).toHaveBeenCalledWith({ type: 'register', user: mockUser })
    })

    it('should handle registration failure', async () => {
      mockFetch.mockImplementation(() => createMockResponse({ error: 'Email already exists' }, 400))

      const client = createJWTAuthClient()

      await expect(
        client.register({ email: 'existing@example.com', password: 'password' }),
      ).rejects.toThrow()

      expect(client.isAuthenticated()).toBe(false)
      expect(client.getState().error).toBeTruthy()
    })
  })

  describe('refresh', () => {
    it('should refresh tokens successfully', async () => {
      // Initial login
      const oldAccessToken = createMockJWT({
        sub: mockUser.id,
        exp: Math.floor(Date.now() / 1000) + 60,
      })
      mockFetch.mockImplementation(() =>
        createMockResponse({
          user: mockUser,
          accessToken: oldAccessToken,
          refreshToken: 'refresh-old',
        }),
      )

      const client = createJWTAuthClient({ autoRefresh: false })
      await client.login({ email: 'test@example.com', password: 'password' })

      // Refresh
      const newAccessToken = createMockJWT({
        sub: mockUser.id,
        exp: Math.floor(Date.now() / 1000) + 3600,
      })
      mockFetch.mockImplementation(() =>
        createMockResponse({
          user: mockUser,
          accessToken: newAccessToken,
          refreshToken: 'refresh-new',
        }),
      )

      const result = await client.refresh()

      expect(result.accessToken).toBe(newAccessToken)
      expect(client.getAccessToken()).toBe(newAccessToken)
      expect(client.getRefreshToken()).toBe('refresh-new')
    })

    it('should throw error when no refresh token available', async () => {
      const client = createJWTAuthClient()

      await expect(client.refresh()).rejects.toThrow('No refresh token available')
    })

    it('should throw I18nError with auth.error.noRefreshToken key when no refresh token', async () => {
      const client = createJWTAuthClient()

      const error = await client.refresh().catch((e: unknown) => e)
      expect(error).toBeInstanceOf(I18nError)
      expect((error as I18nError).i18nKey).toBe('auth.error.noRefreshToken')
    })

    it('falls back to cookie-session restore when no refresh token but the mol_auth hint is set', async () => {
      // Cookie-session APIs (the @molecule/api-resource-user model) never issue
      // a refresh token — login/register return only { accessToken, user } and
      // the durable credential is the httpOnly cookie. refresh() must re-derive
      // the session from that cookie instead of throwing: the auth modal's
      // post-signup finishAuth() relies on it (throwing here silently stranded
      // a just-registered user in the modal, looking not-logged-in).
      ;(globalThis as { document?: { cookie: string } }).document = { cookie: 'mol_auth=1' }
      mockFetch.mockImplementation(() => createMockResponse({ user: mockUser }))
      const client = createJWTAuthClient({ autoRefresh: false })
      try {
        const result = await client.refresh()

        expect(result.user).toEqual(mockUser)
        expect(client.isAuthenticated()).toBe(true)
        expect(client.getUser()).toEqual(mockUser)
        // The restore probe hits the current-user endpoint with credentials.
        const call = mockFetch.mock.calls.find((c) => String(c[0]).includes('/users/me'))
        expect(call, 'refresh() should GET the current-user endpoint').toBeTruthy()
        expect((call?.[1] as RequestInit | undefined)?.credentials).toBe('include')
      } finally {
        delete (globalThis as { document?: unknown }).document
      }
    })

    it('emits a refresh event when the cookie-session fallback restores a session', async () => {
      ;(globalThis as { document?: { cookie: string } }).document = { cookie: 'mol_auth=1' }
      mockFetch.mockImplementation(() => createMockResponse({ user: mockUser }))
      const client = createJWTAuthClient({ autoRefresh: false })
      const eventHandler = vi.fn()
      client.addEventListener(eventHandler)
      try {
        await client.refresh()
        expect(eventHandler).toHaveBeenCalledWith({ type: 'refresh' })
      } finally {
        delete (globalThis as { document?: unknown }).document
      }
    })

    it('still throws when no refresh token and the cookie-restore probe 401s (stale hint)', async () => {
      ;(globalThis as { document?: { cookie: string } }).document = { cookie: 'mol_auth=1' }
      mockFetch.mockImplementation(() => createMockResponse({ error: 'Unauthorized' }, 401))
      const client = createJWTAuthClient({ autoRefresh: false })
      try {
        const error = await client.refresh().catch((e: unknown) => e)
        expect(error).toBeInstanceOf(I18nError)
        expect((error as I18nError).i18nKey).toBe('auth.error.requestFailed')
        expect((error as { status?: number }).status).toBe(401)
        expect(client.isAuthenticated()).toBe(false)
      } finally {
        delete (globalThis as { document?: unknown }).document
      }
    })

    it('should emit refresh event on success', async () => {
      // Login first
      mockFetch.mockImplementation(() =>
        createMockResponse({
          user: mockUser,
          accessToken: createMockJWT({ sub: mockUser.id, exp: Math.floor(Date.now() / 1000) + 60 }),
          refreshToken: 'refresh-token',
        }),
      )

      const client = createJWTAuthClient({ autoRefresh: false })
      await client.login({ email: 'test@example.com', password: 'password' })

      const eventHandler = vi.fn()
      client.addEventListener(eventHandler)

      mockFetch.mockImplementation(() =>
        createMockResponse({
          user: mockUser,
          accessToken: createMockJWT({
            sub: mockUser.id,
            exp: Math.floor(Date.now() / 1000) + 3600,
          }),
        }),
      )

      await client.refresh()

      expect(eventHandler).toHaveBeenCalledWith({ type: 'refresh' })
    })
  })

  describe('requestPasswordReset', () => {
    it('should send password reset request', async () => {
      mockFetch.mockImplementation(() => createMockResponse({}))

      const client = createJWTAuthClient({ baseURL: 'https://api.example.com' })
      await client.requestPasswordReset({ email: 'test@example.com' })

      expect(mockFetch).toHaveBeenCalledWith(
        'https://api.example.com/auth/password/reset',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ email: 'test@example.com' }),
        }),
      )
    })
  })

  describe('confirmPasswordReset', () => {
    it('should confirm password reset', async () => {
      mockFetch.mockImplementation(() => createMockResponse({}))

      const client = createJWTAuthClient({ baseURL: 'https://api.example.com' })
      await client.confirmPasswordReset({ token: 'reset-token-123', password: 'newPassword123' })

      expect(mockFetch).toHaveBeenCalledWith(
        'https://api.example.com/auth/password/reset/confirm',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ token: 'reset-token-123', password: 'newPassword123' }),
        }),
      )
    })

    it('should forward twoFactorToken when provided', async () => {
      mockFetch.mockImplementation(() => createMockResponse({}))

      const client = createJWTAuthClient({ baseURL: 'https://api.example.com' })
      await client.confirmPasswordReset({
        token: 'reset-token-123',
        password: 'newPassword123',
        twoFactorToken: '123456',
      })

      expect(mockFetch).toHaveBeenCalledWith(
        'https://api.example.com/auth/password/reset/confirm',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({
            token: 'reset-token-123',
            password: 'newPassword123',
            twoFactorToken: '123456',
          }),
        }),
      )
    })

    it('should omit twoFactorToken when explicitly undefined', async () => {
      mockFetch.mockImplementation(() => createMockResponse({}))

      const client = createJWTAuthClient({ baseURL: 'https://api.example.com' })
      await client.confirmPasswordReset({
        token: 'reset-token-123',
        password: 'newPassword123',
        twoFactorToken: undefined,
      })

      expect(mockFetch).toHaveBeenCalledWith(
        'https://api.example.com/auth/password/reset/confirm',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ token: 'reset-token-123', password: 'newPassword123' }),
        }),
      )
    })
  })

  describe('updateProfile', () => {
    it('should update user profile', async () => {
      // Login first
      const accessToken = createMockJWT({
        sub: mockUser.id,
        exp: Math.floor(Date.now() / 1000) + 3600,
      })
      mockFetch.mockImplementation(() =>
        createMockResponse({
          user: mockUser,
          accessToken,
        }),
      )

      const client = createJWTAuthClient({ baseURL: 'https://api.example.com' })
      await client.login({ email: 'test@example.com', password: 'password' })

      // Update profile
      const updatedUser = { ...mockUser, name: 'Updated Name' }
      mockFetch.mockImplementation(() => createMockResponse(updatedUser))

      const result = await client.updateProfile({ name: 'Updated Name' })

      expect(result.name).toBe('Updated Name')
      expect(client.getUser()?.name).toBe('Updated Name')
      expect(mockFetch).toHaveBeenCalledWith(
        'https://api.example.com/auth/profile',
        expect.objectContaining({
          method: 'PATCH',
          body: JSON.stringify({ name: 'Updated Name' }),
          headers: expect.objectContaining({
            Authorization: `Bearer ${accessToken}`,
          }),
        }),
      )
    })
  })

  describe('changePassword', () => {
    it('should change password', async () => {
      // Login first
      const accessToken = createMockJWT({
        sub: mockUser.id,
        exp: Math.floor(Date.now() / 1000) + 3600,
      })
      mockFetch.mockImplementation(() =>
        createMockResponse({
          user: mockUser,
          accessToken,
        }),
      )

      const client = createJWTAuthClient({ baseURL: 'https://api.example.com' })
      await client.login({ email: 'test@example.com', password: 'password' })

      mockFetch.mockImplementation(() => createMockResponse({}))

      await client.changePassword('oldPassword', 'newPassword')

      expect(mockFetch).toHaveBeenCalledWith(
        'https://api.example.com/auth/password/change',
        expect.objectContaining({
          method: 'POST',
          // Client translates the legacy `oldPassword` arg to the canonical
          // `currentPassword` field the server (api-resource-user) reads.
          body: JSON.stringify({ currentPassword: 'oldPassword', newPassword: 'newPassword' }),
        }),
      )
    })
  })

  describe('custom password endpoints', () => {
    it('should use custom forgotPasswordEndpoint', async () => {
      mockFetch.mockImplementation(() => createMockResponse({}))

      const client = createJWTAuthClient({
        baseURL: 'https://api.example.com',
        forgotPasswordEndpoint: '/users/forgot-password',
      })
      await client.requestPasswordReset({ email: 'test@example.com' })

      expect(mockFetch).toHaveBeenCalledWith(
        'https://api.example.com/users/forgot-password',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ email: 'test@example.com' }),
        }),
      )
    })

    it('should use custom resetPasswordEndpoint', async () => {
      mockFetch.mockImplementation(() => createMockResponse({}))

      const client = createJWTAuthClient({
        baseURL: 'https://api.example.com',
        resetPasswordEndpoint: '/users/reset-password',
      })
      await client.confirmPasswordReset({ token: 'token-123', password: 'newPass' })

      expect(mockFetch).toHaveBeenCalledWith(
        'https://api.example.com/users/reset-password',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ token: 'token-123', password: 'newPass' }),
        }),
      )
    })

    it('should use custom changePasswordEndpoint', async () => {
      const accessToken = createMockJWT({
        sub: mockUser.id,
        exp: Math.floor(Date.now() / 1000) + 3600,
      })
      mockFetch.mockImplementation(() => createMockResponse({ user: mockUser, accessToken }))

      const client = createJWTAuthClient({
        baseURL: 'https://api.example.com',
        changePasswordEndpoint: '/users/password',
      })
      await client.login({ email: 'test@example.com', password: 'password' })

      mockFetch.mockImplementation(() => createMockResponse({}))
      await client.changePassword('oldPass', 'newPass')

      expect(mockFetch).toHaveBeenCalledWith(
        'https://api.example.com/users/password',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ currentPassword: 'oldPass', newPassword: 'newPass' }),
        }),
      )
    })
  })

  describe('initialize', () => {
    it('should initialize with valid stored token and user', async () => {
      const accessToken = createMockJWT({
        sub: mockUser.id,
        exp: Math.floor(Date.now() / 1000) + 3600,
      })
      const adapter = createMockStorage()
      adapter.setItem('molecule:auth:accessToken', accessToken)
      adapter.setItem('molecule:auth:user', JSON.stringify(mockUser))

      const client = createJWTAuthClient({ autoRefresh: false, storage: adapter })
      await client.initialize()

      expect(client.getState().initialized).toBe(true)
      expect(client.isAuthenticated()).toBe(true)
      expect(client.getUser()).toEqual(mockUser)
    })

    it('keeps the stored session when the token is expired and nothing can verify it', async () => {
      // Only an explicit 401/403 ends a stored session (xr-molecule-flash-m177):
      // the stored token AND user are rendered optimistically, and an expired token
      // with no refresh token and no cookie hint gives the server nothing to ask.
      // The API's next 401 — or `validateSession()`/logout — decides.
      const expiredToken = createMockJWT({
        sub: mockUser.id,
        exp: Math.floor(Date.now() / 1000) - 3600,
      })
      const adapter = createMockStorage()
      adapter.setItem('molecule:auth:accessToken', expiredToken)
      adapter.setItem('molecule:auth:user', JSON.stringify(mockUser))

      const client = createJWTAuthClient({ storage: adapter })
      await client.initialize()

      expect(client.getState().initialized).toBe(true)
      expect(client.getState().status).toBe('authenticated')
      expect(client.isAuthenticated()).toBe(true)
      expect(client.getUser()).toEqual(mockUser)
    })

    it('should attempt refresh if token expired but refresh token exists', async () => {
      const expiredToken = createMockJWT({
        sub: mockUser.id,
        exp: Math.floor(Date.now() / 1000) - 3600,
      })
      const newToken = createMockJWT({
        sub: mockUser.id,
        exp: Math.floor(Date.now() / 1000) + 3600,
      })

      const adapter = createMockStorage()
      adapter.setItem('molecule:auth:accessToken', expiredToken)
      adapter.setItem('molecule:auth:refreshToken', 'refresh-token')
      adapter.setItem('molecule:auth:user', JSON.stringify(mockUser))

      mockFetch.mockImplementation(() =>
        createMockResponse({
          user: mockUser,
          accessToken: newToken,
        }),
      )

      const client = createJWTAuthClient({ autoRefresh: false, storage: adapter })
      await client.initialize()

      expect(client.getState().initialized).toBe(true)
      expect(client.isAuthenticated()).toBe(true)
      expect(client.getAccessToken()).toBe(newToken)
    })

    it('should clear state if refresh fails during initialize', async () => {
      const expiredToken = createMockJWT({
        sub: mockUser.id,
        exp: Math.floor(Date.now() / 1000) - 3600,
      })

      const adapter = createMockStorage()
      adapter.setItem('molecule:auth:accessToken', expiredToken)
      adapter.setItem('molecule:auth:refreshToken', 'refresh-token')
      adapter.setItem('molecule:auth:user', JSON.stringify(mockUser))

      mockFetch.mockImplementation(() => createMockResponse({ error: 'Refresh failed' }, 401))

      const client = createJWTAuthClient({ storage: adapter })
      await client.initialize()

      expect(client.getState().initialized).toBe(true)
      expect(client.isAuthenticated()).toBe(false)
    })

    it('should initialize as unauthenticated when no stored tokens', async () => {
      // No stored token AND the cookie-restore probe fails (no valid session
      // cookie) → stays unauthenticated.
      mockFetch.mockImplementation(() => createMockResponse({ error: 'Unauthorized' }, 401))
      const client = createJWTAuthClient()
      await client.initialize()

      expect(client.getState().initialized).toBe(true)
      expect(client.isAuthenticated()).toBe(false)
    })

    it('[M1-1] restores the session from the httpOnly cookie when the presence hint is set', async () => {
      // After a full page load the in-memory bearer token is gone, but the
      // httpOnly session cookie persists. The non-httpOnly `mol_auth` hint tells
      // initialize() a session plausibly exists, so it probes the current-user
      // endpoint with credentials and re-establishes the session from the cookie.
      // Test env is `node` (no document) — mock the presence hint the client reads.
      ;(globalThis as { document?: { cookie: string } }).document = { cookie: 'mol_auth=1' }
      mockFetch.mockImplementation(() => createMockResponse({ user: mockUser }))
      const client = createJWTAuthClient({ autoRefresh: false })
      try {
        await client.initialize()

        expect(client.getState().initialized).toBe(true)
        expect(client.isAuthenticated()).toBe(true)
        expect(client.getUser()).toEqual(mockUser)
        // The restore call hits the current-user endpoint with credentials.
        const call = mockFetch.mock.calls.find((c) => String(c[0]).includes('/users/me'))
        expect(call, 'initialize() should GET the current-user endpoint').toBeTruthy()
        expect((call?.[1] as RequestInit | undefined)?.credentials).toBe('include')
      } finally {
        delete (globalThis as { document?: unknown }).document
      }
    })

    it('[M1-1] does NOT probe for restore when the session hint is absent (anonymous load)', async () => {
      // No `mol_auth` hint (no document in node env) → an anonymous/public page
      // load. initialize() must make ZERO API calls (no guaranteed-401
      // /users/me, no console error).
      delete (globalThis as { document?: unknown }).document
      mockFetch.mockImplementation(() => createMockResponse({ user: mockUser }))
      const client = createJWTAuthClient({ autoRefresh: false })
      await client.initialize()

      expect(client.getState().initialized).toBe(true)
      expect(client.isAuthenticated()).toBe(false)
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('[M1-1] remains unauthenticated if cookie-restore returns 401 (stale hint)', async () => {
      ;(globalThis as { document?: { cookie: string } }).document = { cookie: 'mol_auth=1' }
      mockFetch.mockImplementation(() => createMockResponse({ error: 'Unauthorized' }, 401))
      const client = createJWTAuthClient({ autoRefresh: false })
      try {
        await client.initialize()

        expect(client.getState().initialized).toBe(true)
        expect(client.isAuthenticated()).toBe(false)
      } finally {
        delete (globalThis as { document?: unknown }).document
      }
    })

    it('rejects a restore when shouldRestoreUser returns false and clears the hint', async () => {
      // The server DOES have a session — an anonymous/guest one whose user row
      // must not hydrate as a signed-in client. The restore is rejected, state
      // stays unauthenticated, and the stale `mol_auth` hint is deleted so
      // later loads skip the probe.
      ;(globalThis as { document?: { cookie: string } }).document = { cookie: 'mol_auth=1' }
      const anonymousUser = { ...mockUser, isAnonymous: true }
      mockFetch.mockImplementation(() => createMockResponse({ user: anonymousUser }))
      const client = createJWTAuthClient({
        autoRefresh: false,
        shouldRestoreUser: (user) => (user as { isAnonymous?: boolean }).isAnonymous !== true,
      })
      try {
        await client.initialize()

        expect(client.getState().initialized).toBe(true)
        expect(client.isAuthenticated()).toBe(false)
        expect(client.getUser()).toBeNull()
        // The hint was cleared (a deletion write hit document.cookie).
        const doc = (globalThis as { document?: { cookie: string } }).document
        expect(doc?.cookie).toContain('mol_auth=')
        expect(doc?.cookie).toContain('Max-Age=0')
      } finally {
        delete (globalThis as { document?: unknown }).document
      }
    })

    it('accepts a restore when shouldRestoreUser returns true', async () => {
      ;(globalThis as { document?: { cookie: string } }).document = { cookie: 'mol_auth=1' }
      mockFetch.mockImplementation(() => createMockResponse({ user: mockUser }))
      const client = createJWTAuthClient({
        autoRefresh: false,
        shouldRestoreUser: (user) => (user as { isAnonymous?: boolean }).isAnonymous !== true,
      })
      try {
        await client.initialize()

        expect(client.isAuthenticated()).toBe(true)
        expect(client.getUser()).toEqual(mockUser)
      } finally {
        delete (globalThis as { document?: unknown }).document
      }
    })

    it('whenRestored resolves only once the restore has settled', async () => {
      // X1 xr-molecule-flash-m95: a page effect fetched viewer-dependent data while the
      // restore was still in flight. The http client awaits this promise before every
      // request, so it must not resolve early.
      ;(globalThis as { document?: { cookie: string } }).document = { cookie: 'mol_auth=1' }
      let releaseRestore!: () => void
      const restoreGate = new Promise<void>((resolve) => {
        releaseRestore = resolve
      })
      mockFetch.mockImplementation(async () => {
        await restoreGate
        return createMockResponse({ user: mockUser })
      })
      const client = createJWTAuthClient({ autoRefresh: false })
      try {
        const initialized = client.initialize()
        let settled = false
        void client.whenRestored?.().then(() => {
          settled = true
        })

        // The restore is held open: nothing may have settled yet.
        await Promise.resolve()
        await Promise.resolve()
        expect(settled).toBe(false)
        expect(client.getState().initialized).toBe(false)

        releaseRestore()
        await initialized
        await client.whenRestored?.()
        expect(settled).toBe(true)
        expect(client.getState().initialized).toBe(true)
      } finally {
        delete (globalThis as { document?: unknown }).document
      }
    })

    it('whenRestored resolves immediately before initialize() and after it', async () => {
      const client = createJWTAuthClient({ autoRefresh: false })
      // Before any initialize(): a request must never be held forever by a restore
      // that will never run (an app that bonds auth but never initializes).
      await expect(client.whenRestored?.()).resolves.toBeUndefined()

      mockFetch.mockImplementation(() => createMockResponse({ error: 'Unauthorized' }, 401))
      await client.initialize()
      await expect(client.whenRestored?.()).resolves.toBeUndefined()
    })

    it('whenRestored resolves (does not reject) when the restore fails', async () => {
      // The http client awaits this promise before EVERY request: a rejected restore
      // handed to that await would reject unrelated requests.
      ;(globalThis as { document?: { cookie: string } }).document = { cookie: 'mol_auth=1' }
      mockFetch.mockImplementation(() => {
        throw new Error('network down')
      })
      const client = createJWTAuthClient({ autoRefresh: false })
      try {
        await client.initialize()
        await expect(client.whenRestored?.()).resolves.toBeUndefined()
      } finally {
        delete (globalThis as { document?: unknown }).document
      }
    })
  })

  describe('subscribe', () => {
    it('should notify subscribers on state changes', async () => {
      mockFetch.mockImplementation(() =>
        createMockResponse({
          user: mockUser,
          accessToken: createMockJWT({
            sub: mockUser.id,
            exp: Math.floor(Date.now() / 1000) + 3600,
          }),
        }),
      )

      const client = createJWTAuthClient()
      const callback = vi.fn()

      client.subscribe(callback)
      await client.login({ email: 'test@example.com', password: 'password' })

      expect(callback).toHaveBeenCalled()
      const lastCall = callback.mock.calls[callback.mock.calls.length - 1][0]
      expect(lastCall.authenticated).toBe(true)
    })

    it('should allow unsubscribing', async () => {
      mockFetch.mockImplementation(() =>
        createMockResponse({
          user: mockUser,
          accessToken: createMockJWT({
            sub: mockUser.id,
            exp: Math.floor(Date.now() / 1000) + 3600,
          }),
        }),
      )

      const client = createJWTAuthClient()
      const callback = vi.fn()

      const unsubscribe = client.subscribe(callback)
      unsubscribe()

      await client.login({ email: 'test@example.com', password: 'password' })

      expect(callback).not.toHaveBeenCalled()
    })
  })

  describe('addEventListener', () => {
    it('should add and remove event listeners', async () => {
      mockFetch.mockImplementation(() =>
        createMockResponse({
          user: mockUser,
          accessToken: createMockJWT({
            sub: mockUser.id,
            exp: Math.floor(Date.now() / 1000) + 3600,
          }),
        }),
      )

      const client = createJWTAuthClient()
      const listener = vi.fn()

      const removeListener = client.addEventListener(listener)
      await client.login({ email: 'test@example.com', password: 'password' })

      expect(listener).toHaveBeenCalledWith({ type: 'login', user: mockUser })

      listener.mockClear()
      removeListener()

      mockFetch.mockImplementation(() => createMockResponse({}))
      await client.logout()

      expect(listener).not.toHaveBeenCalled()
    })
  })

  describe('destroy', () => {
    it('should clean up resources', async () => {
      mockFetch.mockImplementation(() =>
        createMockResponse({
          user: mockUser,
          accessToken: createMockJWT({
            sub: mockUser.id,
            exp: Math.floor(Date.now() / 1000) + 3600,
          }),
        }),
      )

      const client = createJWTAuthClient()
      const stateCallback = vi.fn()
      const eventCallback = vi.fn()

      client.subscribe(stateCallback)
      client.addEventListener(eventCallback)
      await client.login({ email: 'test@example.com', password: 'password' })

      stateCallback.mockClear()
      eventCallback.mockClear()

      client.destroy()

      // Callbacks should not be called after destroy
      mockFetch.mockImplementation(() => createMockResponse({}))
      try {
        await client.logout()
      } catch (_error) {
        // Safe to ignore — the test only verifies that callbacks are not called after destroy
      }

      expect(stateCallback).not.toHaveBeenCalled()
      expect(eventCallback).not.toHaveBeenCalled()
    })
  })

  describe('auto refresh', () => {
    beforeEach(() => {
      vi.useFakeTimers()
    })

    afterEach(() => {
      vi.useRealTimers()
    })

    it('should schedule token refresh', async () => {
      const expiresIn = 120 // 2 minutes
      const accessToken = createMockJWT({
        sub: mockUser.id,
        exp: Math.floor(Date.now() / 1000) + expiresIn,
      })

      mockFetch.mockImplementation(() =>
        createMockResponse({
          user: mockUser,
          accessToken,
          refreshToken: 'refresh-token',
        }),
      )

      const client = createJWTAuthClient({
        autoRefresh: true,
        refreshBuffer: 60, // Refresh 60s before expiry
      })
      await client.login({ email: 'test@example.com', password: 'password' })

      // Advance time to just before refresh should happen
      const newAccessToken = createMockJWT({
        sub: mockUser.id,
        exp: Math.floor(Date.now() / 1000) + 3600,
      })
      mockFetch.mockImplementation(() =>
        createMockResponse({
          user: mockUser,
          accessToken: newAccessToken,
        }),
      )

      // Advance timer to trigger refresh (expiresIn - refreshBuffer = 60 seconds)
      vi.advanceTimersByTime(60 * 1000)

      // Allow async operations to complete
      await vi.runAllTimersAsync()

      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringContaining('/auth/refresh'),
        expect.any(Object),
      )
    })

    it('[m148] schedules nothing and never logs out when the API issued no refresh token', async () => {
      const accessToken = createMockJWT({
        sub: mockUser.id,
        exp: Math.floor(Date.now() / 1000) + 120,
      })
      // Cookie-session APIs (the @molecule/api-resource-user model) answer
      // login with `{ accessToken, user }` and NO refresh token.
      mockFetch.mockImplementation(() => createMockResponse({ user: mockUser, accessToken }))

      const client = createJWTAuthClient({ autoRefresh: true, refreshBuffer: 60 })
      await client.login({ email: 'test@example.com', password: 'password' })
      mockFetch.mockClear()

      // Past the moment a refresh would have fired, and past the token's own
      // expiry: no timer may fire, no request may go out, and the session must
      // survive — logging out here is the m148 bug (an app signed itself out
      // right after register while its access token was still valid).
      await vi.advanceTimersByTimeAsync(200 * 1000)

      expect(mockFetch).not.toHaveBeenCalled()
      expect(client.isAuthenticated()).toBe(true)
      expect(client.getAccessToken()).toBe(accessToken)

      // Only an actual rejection ends the session.
      mockFetch.mockImplementationOnce(() => createMockResponse({ error: 'Unauthorized' }, 401))
      await client.validateSession!()

      expect(client.isAuthenticated()).toBe(false)
      expect(client.getAccessToken()).toBeNull()
    })

    it('[m148] does not log out when a refresh token vanished before the timer fired', async () => {
      const storage = createMockStorage()
      const accessToken = createMockJWT({
        sub: mockUser.id,
        exp: Math.floor(Date.now() / 1000) + 120,
      })
      mockFetch.mockImplementation(() =>
        createMockResponse({ user: mockUser, accessToken, refreshToken: 'refresh-token' }),
      )

      const client = createJWTAuthClient({
        autoRefresh: true,
        refreshBuffer: 60,
        storage,
      })
      await client.login({ email: 'test@example.com', password: 'password' })
      mockFetch.mockClear()

      // The scheduler only decides once; the token can disappear afterwards
      // (another tab logging out, a cleared store). The timer's failure is
      // "nothing to refresh with", not a dead session.
      storage.removeItem('molecule:auth:refreshToken')
      await vi.advanceTimersByTimeAsync(120 * 1000)

      expect(mockFetch).not.toHaveBeenCalled()
      expect(client.isAuthenticated()).toBe(true)
      expect(client.getAccessToken()).toBe(accessToken)
    })

    it('logs out when a refresh WITH a refresh token fails', async () => {
      const accessToken = createMockJWT({
        sub: mockUser.id,
        exp: Math.floor(Date.now() / 1000) + 120,
      })
      mockFetch.mockImplementation(() =>
        createMockResponse({ user: mockUser, accessToken, refreshToken: 'refresh-token' }),
      )

      const client = createJWTAuthClient({ autoRefresh: true, refreshBuffer: 60 })
      await client.login({ email: 'test@example.com', password: 'password' })

      // The refresh itself is refused — the server has revoked the token.
      mockFetch.mockImplementation(() => createMockResponse({ error: 'Unauthorized' }, 401))
      await vi.advanceTimersByTimeAsync(120 * 1000)

      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringContaining('/auth/refresh'),
        expect.any(Object),
      )
      expect(client.isAuthenticated()).toBe(false)
      expect(client.getAccessToken()).toBeNull()
    })

    it('a refresh that fails on the NETWORK keeps the session (no response is not a rejection)', async () => {
      const accessToken = createMockJWT({
        sub: mockUser.id,
        exp: Math.floor(Date.now() / 1000) + 120,
      })
      mockFetch.mockImplementation(() =>
        createMockResponse({ user: mockUser, accessToken, refreshToken: 'refresh-token' }),
      )

      const client = createJWTAuthClient({ autoRefresh: true, refreshBuffer: 60 })
      await client.login({ email: 'test@example.com', password: 'password' })

      // An aborted request or a dropped connection arrives as a rejecting fetch
      // with no HTTP status at all — it says nothing about the credential, so it
      // must not sign the user out (the m159 class).
      mockFetch.mockRejectedValue(new TypeError('Failed to fetch'))
      await vi.advanceTimersByTimeAsync(120 * 1000)

      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringContaining('/auth/refresh'),
        expect.any(Object),
      )
      expect(client.isAuthenticated()).toBe(true)
      expect(client.getAccessToken()).toBe(accessToken)
      expect(client.getUser()).toEqual(mockUser)
    })
  })
})

/**
 * Provider Tests
 */
describe('Auth Provider', () => {
  const mockFetch = vi.fn()

  beforeEach(() => {
    vi.stubGlobal('fetch', mockFetch)
    mockFetch.mockReset()
    // Reset the provider's current client
    setClient(createJWTAuthClient())
  })

  describe('setClient / getClient', () => {
    it('should set and get custom client', () => {
      const customClient = createJWTAuthClient({ baseURL: 'https://custom.com' })
      setClient(customClient)

      expect(getClient()).toBe(customClient)
    })

    it('should create default client if none set', () => {
      // Create a fresh module state by getting client
      const client = getClient()
      expect(client).toBeDefined()
      expect(typeof client.login).toBe('function')
    })
  })
})

/**
 * Utility Functions Tests
 */
describe('Auth Utilities', () => {
  const mockFetch = vi.fn()

  beforeEach(() => {
    vi.stubGlobal('fetch', mockFetch)
    mockFetch.mockReset()
    // Reset provider state
    setClient(createJWTAuthClient())
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  describe('isAuthenticated', () => {
    it('should return false when not logged in', () => {
      expect(isAuthenticated()).toBe(false)
    })

    it('should return true after login', async () => {
      mockFetch.mockImplementation(() =>
        createMockResponse({
          user: mockUser,
          accessToken: createMockJWT({
            sub: mockUser.id,
            exp: Math.floor(Date.now() / 1000) + 3600,
          }),
        }),
      )

      await login({ email: 'test@example.com', password: 'password' })

      expect(isAuthenticated()).toBe(true)
    })
  })

  describe('getUser', () => {
    it('should return null when not logged in', () => {
      expect(getUser()).toBeNull()
    })

    it('should return user after login', async () => {
      mockFetch.mockImplementation(() =>
        createMockResponse({
          user: mockUser,
          accessToken: createMockJWT({
            sub: mockUser.id,
            exp: Math.floor(Date.now() / 1000) + 3600,
          }),
        }),
      )

      await login({ email: 'test@example.com', password: 'password' })

      expect(getUser()).toEqual(mockUser)
    })

    it('should work with typed user profiles', async () => {
      interface CustomUser extends UserProfile {
        customField: string
      }

      const customUser: CustomUser = { ...mockUser, customField: 'custom' }
      mockFetch.mockImplementation(() =>
        createMockResponse({
          user: customUser,
          accessToken: createMockJWT({
            sub: mockUser.id,
            exp: Math.floor(Date.now() / 1000) + 3600,
          }),
        }),
      )

      await login({ email: 'test@example.com', password: 'password' })

      const user = getUser<CustomUser>()
      expect(user?.customField).toBe('custom')
    })
  })

  describe('login', () => {
    it('should login using the global client', async () => {
      mockFetch.mockImplementation(() =>
        createMockResponse({
          user: mockUser,
          accessToken: createMockJWT({
            sub: mockUser.id,
            exp: Math.floor(Date.now() / 1000) + 3600,
          }),
        }),
      )

      const result = await login({ email: 'test@example.com', password: 'password' })

      expect(result.user).toEqual(mockUser)
      expect(isAuthenticated()).toBe(true)
    })
  })

  describe('logout', () => {
    it('should logout using the global client', async () => {
      mockFetch.mockImplementation(() =>
        createMockResponse({
          user: mockUser,
          accessToken: createMockJWT({
            sub: mockUser.id,
            exp: Math.floor(Date.now() / 1000) + 3600,
          }),
        }),
      )

      await login({ email: 'test@example.com', password: 'password' })
      expect(isAuthenticated()).toBe(true)

      mockFetch.mockImplementation(() => createMockResponse({}))
      await logout()

      expect(isAuthenticated()).toBe(false)
    })
  })

  describe('register', () => {
    it('should register using the global client', async () => {
      mockFetch.mockImplementation(() =>
        createMockResponse({
          user: mockUser,
          accessToken: createMockJWT({
            sub: mockUser.id,
            exp: Math.floor(Date.now() / 1000) + 3600,
          }),
        }),
      )

      const result = await register({ email: 'new@example.com', password: 'password123' })

      expect(result.user).toEqual(mockUser)
      expect(isAuthenticated()).toBe(true)
    })
  })
})
