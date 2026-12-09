/**
 * Tests for Facebook OAuth provider.
 *
 * @module
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mockPost = vi.fn()
const mockGet = vi.fn()
const mockLoggerError = vi.fn()
const mockLoggerWarn = vi.fn()
const mockFailure = vi.fn()

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: mockFailure,
}))

vi.mock('@molecule/api-http', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  post: mockPost,
  get: mockGet,
}))

vi.mock('@molecule/api-bond', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getLogger: () => ({
    debug: vi.fn(),
    info: vi.fn(),
    warn: mockLoggerWarn,
    error: mockLoggerError,
  }),
}))

vi.mock('@molecule/api-oauth', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
}))

describe('Facebook OAuth Provider', () => {
  const originalEnv = process.env

  beforeEach(() => {
    vi.clearAllMocks()
    process.env = { ...originalEnv }
    process.env.OAUTH_FACEBOOK_CLIENT_ID = 'test-fb-app-id'
    process.env.OAUTH_FACEBOOK_CLIENT_SECRET = 'test-fb-app-secret'
    process.env.APP_ORIGIN = 'http://localhost:3000'
  })

  afterEach(() => {
    process.env = originalEnv
    vi.resetModules()
  })

  describe('serverName', () => {
    it('should be "facebook"', async () => {
      const { serverName } = await import('../verify.js')
      expect(serverName).toBe('facebook')
    })
  })

  describe('verify', () => {
    it('verifies OAuth code and returns normalized Facebook user props', async () => {
      mockPost.mockResolvedValue({
        data: {
          access_token: 'fb-access-token',
          token_type: 'bearer',
        },
      })

      mockGet.mockResolvedValue({
        data: {
          id: '10159823456789',
          name: 'Jane Doe',
          email: 'jane@example.com',
          picture: {
            data: {
              url: 'https://platform-lookaside.fbsbx.com/pic.jpg',
              is_silhouette: false,
            },
          },
        },
      })

      const { verify } = await import('../verify.js')
      const result = await verify('fb-code', 'unused-verifier')

      expect(mockPost).toHaveBeenCalledWith(
        'https://graph.facebook.com/oauth/access_token',
        'client_id=test-fb-app-id&client_secret=test-fb-app-secret&code=fb-code&redirect_uri=http%3A%2F%2Flocalhost%3A3000',
        {
          headers: {
            accept: 'application/json',
            'content-type': 'application/x-www-form-urlencoded',
          },
          redirect: 'error',
          timeout: 15000,
        },
      )

      expect(mockGet).toHaveBeenCalledWith(
        'https://graph.facebook.com/me?fields=id,name,email,picture.type(large)',
        {
          headers: {
            accept: 'application/json',
            authorization: 'Bearer fb-access-token',
          },
          redirect: 'error',
          timeout: 15000,
        },
      )

      expect(result).toEqual({
        username: 'jane@example.com@facebook',
        name: 'Jane Doe',
        avatar: 'https://platform-lookaside.fbsbx.com/pic.jpg',
        email: 'jane@example.com',
        emailVerified: false,
        oauthServer: 'facebook',
        oauthId: '10159823456789',
        oauthData: {
          id: '10159823456789',
          name: 'Jane Doe',
          email: 'jane@example.com',
          picture: {
            data: {
              url: 'https://platform-lookaside.fbsbx.com/pic.jpg',
              is_silhouette: false,
            },
          },
        },
      })
    })

    it('omits silhouette avatars and handles missing email', async () => {
      mockPost.mockResolvedValue({ data: { access_token: 'tok' } })
      mockGet.mockResolvedValue({
        data: {
          id: '999',
          name: 'No Pic',
          picture: { data: { url: 'https://fb.example/sil.png', is_silhouette: true } },
        },
      })

      const { verify } = await import('../verify.js')
      const result = await verify('code')
      expect(result).not.toBeNull()
      expect(result!.avatar).toBeUndefined()
      expect(result!.email).toBeUndefined()
      expect(result!.username).toBe('999@facebook')
    })

    it('returns null when Facebook rejects an expired/used code (OAuthException 100/36009)', async () => {
      mockPost.mockRejectedValue({
        response: {
          status: 400,
          data: {
            error: {
              message: 'This authorization code has been used.',
              type: 'OAuthException',
              code: 100,
              error_subcode: 36009,
            },
          },
        },
      })

      const { verify } = await import('../verify.js')
      const result = await verify('reused-code')
      expect(result).toBeNull()
      expect(mockGet).not.toHaveBeenCalled()
      expect(mockLoggerWarn).toHaveBeenCalled()
      expect(mockLoggerError).not.toHaveBeenCalled()
    })

    it('still throws for OAuthException misconfiguration (wrong app secret)', async () => {
      mockPost.mockRejectedValue({
        response: {
          status: 400,
          data: {
            error: {
              message: 'Error validating client secret.',
              type: 'OAuthException',
              code: 1,
            },
          },
        },
      })

      const { verify } = await import('../verify.js')
      await expect(verify('code')).rejects.toBeDefined()
      expect(mockLoggerError).toHaveBeenCalled()
    })

    it('redacts client_secret and token on failure (CWE-532)', async () => {
      mockPost.mockResolvedValue({ data: { access_token: 'fb+tok' } })
      mockGet.mockRejectedValue(new Error('secret=test-fb-app-secret token=fb+tok'))

      const { verify } = await import('../verify.js')
      await expect(verify('fb-code')).rejects.toThrow('secret=[REDACTED] token=[REDACTED]')
      for (const call of mockLoggerError.mock.calls) {
        expect(JSON.stringify(call)).not.toContain('test-fb-app-secret')
        expect(JSON.stringify(call)).not.toContain('fb+tok')
      }
    })
  })

  describe('getAuthorizeUrl', () => {
    it('builds Facebook authorize URL without PKCE params', async () => {
      const { getAuthorizeUrl } = await import('../authorize.js')
      const raw = getAuthorizeUrl({
        redirectUri: 'https://www.molecule.dev',
        state: 'state-fb',
        codeChallenge: 'ignored-challenge',
        codeChallengeMethod: 'S256',
      })
      expect(raw).not.toBeNull()
      const url = new URL(raw!)
      expect(url.origin + url.pathname).toBe('https://www.facebook.com/dialog/oauth')
      expect(url.searchParams.get('client_id')).toBe('test-fb-app-id')
      expect(url.searchParams.get('redirect_uri')).toBe('https://www.molecule.dev')
      expect(url.searchParams.get('response_type')).toBe('code')
      expect(url.searchParams.get('scope')).toBe('email,public_profile')
      expect(url.searchParams.get('state')).toBe('state-fb')
      expect(url.searchParams.has('code_challenge')).toBe(false)
      expect(url.searchParams.has('code_challenge_method')).toBe(false)
    })

    it('returns null when OAUTH_FACEBOOK_CLIENT_ID is unset', async () => {
      delete process.env.OAUTH_FACEBOOK_CLIENT_ID
      const { getAuthorizeUrl } = await import('../authorize.js')
      expect(getAuthorizeUrl({ state: 's' })).toBeNull()
    })
  })

  describe('index exports and secrets', () => {
    it('exports serverName, verify, getAuthorizeUrl and registers secrets', async () => {
      const { getSecretDefinition } = await import('@molecule/api-secrets')
      const exports = await import('../index.js')
      expect(exports.serverName).toBe('facebook')
      expect(exports.verify).toBeDefined()
      expect(exports.getAuthorizeUrl).toBeDefined()
      expect(getSecretDefinition('OAUTH_FACEBOOK_CLIENT_ID')).toBeDefined()
      expect(getSecretDefinition('OAUTH_FACEBOOK_CLIENT_SECRET')).toBeDefined()
    })
  })
})
