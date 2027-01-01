import { beforeEach, describe, expect, it, vi } from 'vitest'

import type * as ProviderModule from '../provider.js'
import type { OAuthClientProvider, OAuthConfig } from '../types.js'

let setProvider: typeof ProviderModule.setProvider
let getProvider: typeof ProviderModule.getProvider
let hasProvider: typeof ProviderModule.hasProvider
let getAuthorizationUrl: typeof ProviderModule.getAuthorizationUrl
let getToken: typeof ProviderModule.getToken
let refreshToken: typeof ProviderModule.refreshToken
let request: typeof ProviderModule.request
let revokeToken: typeof ProviderModule.revokeToken

const mockConfig: OAuthConfig = {
  id: 'github',
  clientId: 'client-123',
  clientSecret: 'secret-456',
  authorizationUrl: 'https://github.com/login/oauth/authorize',
  tokenUrl: 'https://github.com/login/oauth/access_token',
  redirectUri: 'https://myapp.com/callback',
  scopes: ['user', 'repo'],
}

const createMockProvider = (overrides?: Partial<OAuthClientProvider>): OAuthClientProvider => ({
  getAuthorizationUrl: vi
    .fn()
    .mockReturnValue('https://github.com/login/oauth/authorize?client_id=client-123'),
  getToken: vi.fn().mockResolvedValue({
    accessToken: 'access-token-abc',
    refreshToken: 'refresh-token-xyz',
    tokenType: 'Bearer',
    expiresIn: 3600,
  }),
  refreshToken: vi.fn().mockResolvedValue({
    accessToken: 'new-access-token',
    tokenType: 'Bearer',
    expiresIn: 3600,
  }),
  request: vi.fn().mockResolvedValue({ login: 'octocat', id: 1 }),
  revokeToken: vi.fn().mockResolvedValue(undefined),
  ...overrides,
})

describe('oauth-client provider', () => {
  beforeEach(async () => {
    vi.resetModules()
    const providerModule = await import('../provider.js')
    setProvider = providerModule.setProvider
    getProvider = providerModule.getProvider
    hasProvider = providerModule.hasProvider
    getAuthorizationUrl = providerModule.getAuthorizationUrl
    getToken = providerModule.getToken
    refreshToken = providerModule.refreshToken
    request = providerModule.request
    revokeToken = providerModule.revokeToken
  })

  describe('provider management', () => {
    it('should throw when no provider is set', () => {
      expect(() => getProvider()).toThrow(
        "OAuth client provider not configured. Bond one first using bond('oauth-client', provider).",
      )
    })

    it('should return false when no provider is configured', () => {
      expect(hasProvider()).toBe(false)
    })

    it('should set and get provider', () => {
      const mockProvider = createMockProvider()
      setProvider(mockProvider)
      expect(getProvider()).toBe(mockProvider)
    })

    it('should return true when provider is configured', () => {
      const mockProvider = createMockProvider()
      setProvider(mockProvider)
      expect(hasProvider()).toBe(true)
    })
  })

  describe('convenience functions', () => {
    let mockProvider: OAuthClientProvider

    beforeEach(() => {
      mockProvider = createMockProvider()
      setProvider(mockProvider)
    })

    it('should delegate getAuthorizationUrl to provider', () => {
      const options = { state: 'csrf-token' }
      const url = getAuthorizationUrl(mockConfig, options)
      expect(mockProvider.getAuthorizationUrl).toHaveBeenCalledWith(mockConfig, options)
      expect(url).toContain('github.com')
    })

    it('should delegate getToken to provider', async () => {
      const options = { codeVerifier: 'pkce-verifier' }
      const tokens = await getToken(mockConfig, 'auth-code', options)
      expect(mockProvider.getToken).toHaveBeenCalledWith(mockConfig, 'auth-code', options)
      expect(tokens.accessToken).toBe('access-token-abc')
      expect(tokens.tokenType).toBe('Bearer')
    })

    it('should delegate refreshToken to provider', async () => {
      const tokens = await refreshToken(mockConfig, 'refresh-token-xyz')
      expect(mockProvider.refreshToken).toHaveBeenCalledWith(mockConfig, 'refresh-token-xyz')
      expect(tokens.accessToken).toBe('new-access-token')
    })

    it('should delegate request to provider', async () => {
      const tokens = {
        accessToken: 'access-token-abc',
        tokenType: 'Bearer',
      }
      const options = { method: 'GET' as const }
      const result = await request(tokens, 'https://api.github.com/user', options)
      expect(mockProvider.request).toHaveBeenCalledWith(
        tokens,
        'https://api.github.com/user',
        options,
      )
      expect(result).toEqual({ login: 'octocat', id: 1 })
    })

    it('should delegate revokeToken to provider', async () => {
      await revokeToken(mockConfig, 'access-token-abc')
      expect(mockProvider.revokeToken).toHaveBeenCalledWith(mockConfig, 'access-token-abc')
    })
  })

  describe('error handling', () => {
    it('should throw on getAuthorizationUrl when no provider is set', () => {
      expect(() => getAuthorizationUrl(mockConfig)).toThrow(
        "OAuth client provider not configured. Bond one first using bond('oauth-client', provider).",
      )
    })

    it('should throw on getToken when no provider is set', async () => {
      await expect(getToken(mockConfig, 'code')).rejects.toThrow(
        "OAuth client provider not configured. Bond one first using bond('oauth-client', provider).",
      )
    })

    it('should throw on refreshToken when no provider is set', async () => {
      await expect(refreshToken(mockConfig, 'token')).rejects.toThrow(
        "OAuth client provider not configured. Bond one first using bond('oauth-client', provider).",
      )
    })

    it('should throw on request when no provider is set', async () => {
      await expect(
        request({ accessToken: 'a', tokenType: 'Bearer' }, 'https://example.com'),
      ).rejects.toThrow(
        "OAuth client provider not configured. Bond one first using bond('oauth-client', provider).",
      )
    })

    it('should throw on revokeToken when no provider is set', async () => {
      await expect(revokeToken(mockConfig, 'token')).rejects.toThrow(
        "OAuth client provider not configured. Bond one first using bond('oauth-client', provider).",
      )
    })
  })

  describe('PKCE consent, atomic state consumption, expiry conversion, and refresh-token retention', () => {
    it('consumes state once before getToken, converts ISO expiresAt, and keeps stored refreshToken when omitted', async () => {
      const mockGetToken = vi.fn().mockResolvedValue({
        accessToken: 'new-access',
        tokenType: 'Bearer',
        expiresAt: '2026-06-01T12:00:00.000Z',
        scope: 'https://www.googleapis.com/auth/calendar.events',
      })
      setProvider(createMockProvider({ getToken: mockGetToken }))

      const pendingStates = new Map<
        string,
        { userId: string; codeVerifier: string; expiresAt: number }
      >()
      const consumeState = (state: string) => {
        const entry = pendingStates.get(state)
        if (!entry) return null
        pendingStates.delete(state) // atomic single-use clear before token exchange
        return entry.expiresAt >= Date.now() ? entry : null
      }

      pendingStates.set('state-1', {
        userId: 'user-1',
        codeVerifier: 'verifier-secret',
        expiresAt: Date.now() + 60_000,
      })

      const url = getAuthorizationUrl(mockConfig, {
        state: 'state-1',
        codeChallenge: 'challenge-s256',
        codeChallengeMethod: 'S256',
      })
      expect(url).toContain('github.com')

      const consumed = consumeState('state-1')
      expect(consumed).not.toBeNull()
      // Reusing the same state fails immediately before any getToken call.
      expect(consumeState('state-1')).toBeNull()

      const stored = { accessToken: 'old-access', refreshToken: 'existing-refresh', expiresAtMs: 0 }
      const tokens = await getToken(mockConfig, 'auth-code-1', {
        codeVerifier: consumed!.codeVerifier,
      })
      expect(mockGetToken).toHaveBeenCalledTimes(1)

      stored.accessToken = tokens.accessToken
      if (tokens.refreshToken) stored.refreshToken = tokens.refreshToken
      stored.expiresAtMs = tokens.expiresAt ? Date.parse(tokens.expiresAt) : 0

      expect(stored.accessToken).toBe('new-access')
      expect(stored.refreshToken).toBe('existing-refresh')
      expect(stored.expiresAtMs).toBe(Date.parse('2026-06-01T12:00:00.000Z'))
    })

    it('enforces single-use atomic state under concurrency, rejects wrong-user/expired state and missing scopes, retains refresh token on rotation, and revokes on disconnect', async () => {
      const mockGetToken = vi.fn().mockResolvedValue({
        accessToken: 'access-fresh',
        refreshToken: 'refresh-initial',
        tokenType: 'Bearer',
        expiresAt: '2026-06-01T12:00:00.000Z',
        scope: 'user repo',
      })
      const mockRefreshToken = vi.fn().mockResolvedValue({
        accessToken: 'access-rotated',
        tokenType: 'Bearer',
        expiresAt: '2026-06-01T13:00:00.000Z',
      })
      const mockRevokeToken = vi.fn().mockResolvedValue(undefined)
      setProvider(
        createMockProvider({
          getToken: mockGetToken,
          refreshToken: mockRefreshToken,
          revokeToken: mockRevokeToken,
        }),
      )

      const pendingStates = new Map<
        string,
        { userId: string; codeVerifier: string; expiresAt: number }
      >()
      const savedByUser = new Map<
        string,
        { accessToken: string; refreshToken: string; expiresAtMs: number }
      >()
      const requiredScopes = ['user', 'repo']

      const handleCallback = async (params: {
        sessionUserId: string
        state: string
        code: string
        now: number
      }) => {
        const entry = pendingStates.get(params.state)
        if (!entry) throw new Error('state_invalid')
        // Atomic single-use delete before any await or token exchange.
        pendingStates.delete(params.state)
        if (entry.expiresAt < params.now) throw new Error('state_expired')
        if (entry.userId !== params.sessionUserId) throw new Error('state_user_mismatch')

        const tokens = await getToken(mockConfig, params.code, {
          codeVerifier: entry.codeVerifier,
        })
        const granted = new Set((tokens.scope ?? '').split(/\s+/).filter(Boolean))
        if (requiredScopes.some((s) => !granted.has(s))) {
          throw new Error('missing_required_scopes')
        }
        const existing = savedByUser.get(params.sessionUserId)
        savedByUser.set(params.sessionUserId, {
          accessToken: tokens.accessToken,
          refreshToken: tokens.refreshToken ?? existing?.refreshToken ?? '',
          expiresAtMs: tokens.expiresAt ? Date.parse(tokens.expiresAt) : 0,
        })
        return tokens
      }

      const now = Date.parse('2026-06-01T10:00:00.000Z')

      // 1. Concurrent callbacks sharing the same state: strictly ONE wins and calls getToken.
      pendingStates.set('concurrent-state', {
        userId: 'user-1',
        codeVerifier: 'verifier-1',
        expiresAt: now + 60_000,
      })
      const [first, second] = await Promise.allSettled([
        handleCallback({ sessionUserId: 'user-1', state: 'concurrent-state', code: 'c1', now }),
        handleCallback({ sessionUserId: 'user-1', state: 'concurrent-state', code: 'c1', now }),
      ])
      expect([first.status, second.status].sort()).toEqual(['fulfilled', 'rejected'])
      expect(mockGetToken).toHaveBeenCalledTimes(1)

      // 2. Wrong-user state fails before calling getToken.
      pendingStates.set('wrong-user-state', {
        userId: 'user-1',
        codeVerifier: 'verifier-2',
        expiresAt: now + 60_000,
      })
      await expect(
        handleCallback({ sessionUserId: 'user-2', state: 'wrong-user-state', code: 'c2', now }),
      ).rejects.toThrow('state_user_mismatch')
      expect(mockGetToken).toHaveBeenCalledTimes(1)

      // 3. Expired state fails before calling getToken.
      pendingStates.set('expired-state', {
        userId: 'user-1',
        codeVerifier: 'verifier-3',
        expiresAt: now - 1,
      })
      await expect(
        handleCallback({ sessionUserId: 'user-1', state: 'expired-state', code: 'c3', now }),
      ).rejects.toThrow('state_expired')
      expect(mockGetToken).toHaveBeenCalledTimes(1)

      // 4. Missing granted scopes rejects without persisting credentials.
      mockGetToken.mockResolvedValueOnce({
        accessToken: 'partial-scope-access',
        refreshToken: 'partial-refresh',
        tokenType: 'Bearer',
        scope: 'user',
      })
      pendingStates.set('partial-scope-state', {
        userId: 'user-3',
        codeVerifier: 'verifier-4',
        expiresAt: now + 60_000,
      })
      await expect(
        handleCallback({
          sessionUserId: 'user-3',
          state: 'partial-scope-state',
          code: 'c4',
          now,
        }),
      ).rejects.toThrow('missing_required_scopes')
      expect(savedByUser.has('user-3')).toBe(false)

      // 5. Refresh-token retention on rotation when provider omits replacement refreshToken.
      const beforeRotate = savedByUser.get('user-1')!
      const rotated = await refreshToken(mockConfig, beforeRotate.refreshToken)
      savedByUser.set('user-1', {
        accessToken: rotated.accessToken,
        refreshToken: rotated.refreshToken ?? beforeRotate.refreshToken,
        expiresAtMs: rotated.expiresAt ? Date.parse(rotated.expiresAt) : beforeRotate.expiresAtMs,
      })
      expect(savedByUser.get('user-1')).toEqual({
        accessToken: 'access-rotated',
        refreshToken: 'refresh-initial',
        expiresAtMs: Date.parse('2026-06-01T13:00:00.000Z'),
      })

      // 6. Disconnect calls revokeToken before clearing local credentials.
      const toRevoke = savedByUser.get('user-1')!
      await revokeToken(mockConfig, toRevoke.refreshToken)
      savedByUser.delete('user-1')
      expect(mockRevokeToken).toHaveBeenCalledWith(mockConfig, 'refresh-initial')
      expect(savedByUser.has('user-1')).toBe(false)
    })
  })
})
