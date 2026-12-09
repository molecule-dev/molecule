/**
 * Tests for LinkedIn OAuth provider.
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

describe('LinkedIn OAuth Provider', () => {
  const originalEnv = process.env

  beforeEach(() => {
    vi.clearAllMocks()
    process.env = { ...originalEnv }
    process.env.OAUTH_LINKEDIN_CLIENT_ID = 'test-linkedin-client-id'
    process.env.OAUTH_LINKEDIN_CLIENT_SECRET = 'test-linkedin-client-secret'
    process.env.APP_ORIGIN = 'http://localhost:3000'
  })

  afterEach(() => {
    process.env = originalEnv
    vi.resetModules()
  })

  describe('serverName', () => {
    it('should be "linkedin"', async () => {
      const { serverName } = await import('../verify.js')
      expect(serverName).toBe('linkedin')
    })
  })

  describe('verify', () => {
    it('verifies OAuth code and returns normalized LinkedIn OIDC user props', async () => {
      mockPost.mockResolvedValue({
        data: {
          access_token: 'li-access-token',
          expires_in: 5184000,
          scope: 'openid profile email',
        },
      })

      mockGet.mockResolvedValue({
        data: {
          sub: 'li-sub-42',
          name: 'Ada Lovelace',
          given_name: 'Ada',
          family_name: 'Lovelace',
          email: 'ada@example.com',
          email_verified: true,
          picture: 'https://media.licdn.com/pic.jpg',
        },
      })

      const { verify } = await import('../verify.js')
      const result = await verify('li-code', 'unused-verifier')

      expect(mockPost).toHaveBeenCalledWith(
        'https://www.linkedin.com/oauth/v2/accessToken',
        'grant_type=authorization_code&code=li-code&redirect_uri=http%3A%2F%2Flocalhost%3A3000&client_id=test-linkedin-client-id&client_secret=test-linkedin-client-secret',
        {
          headers: {
            accept: 'application/json',
            'content-type': 'application/x-www-form-urlencoded',
          },
          redirect: 'error',
          timeout: 15000,
        },
      )

      expect(mockGet).toHaveBeenCalledWith('https://api.linkedin.com/v2/userinfo', {
        headers: {
          accept: 'application/json',
          authorization: 'Bearer li-access-token',
        },
        redirect: 'error',
        timeout: 15000,
      })

      expect(result).toEqual({
        username: 'ada@example.com@linkedin',
        name: 'Ada Lovelace',
        avatar: 'https://media.licdn.com/pic.jpg',
        email: 'ada@example.com',
        emailVerified: true,
        oauthServer: 'linkedin',
        oauthId: 'li-sub-42',
        oauthData: {
          sub: 'li-sub-42',
          name: 'Ada Lovelace',
          given_name: 'Ada',
          family_name: 'Lovelace',
          email: 'ada@example.com',
          email_verified: true,
          picture: 'https://media.licdn.com/pic.jpg',
        },
      })
    })

    it('falls back to given_name + family_name and handles unverified email', async () => {
      mockPost.mockResolvedValue({ data: { access_token: 'tok' } })
      mockGet.mockResolvedValue({
        data: {
          sub: 'sub-99',
          given_name: 'Grace',
          family_name: 'Hopper',
          email: 'grace@example.com',
          email_verified: false,
        },
      })

      const { verify } = await import('../verify.js')
      const result = await verify('code')
      expect(result).not.toBeNull()
      expect(result!.name).toBe('Grace Hopper')
      expect(result!.emailVerified).toBe(false)
    })

    it('returns null on 400 invalid_grant without calling userinfo', async () => {
      mockPost.mockRejectedValue({
        response: { status: 400, data: { error: 'invalid_grant' } },
      })

      const { verify } = await import('../verify.js')
      const result = await verify('expired-code')
      expect(result).toBeNull()
      expect(mockGet).not.toHaveBeenCalled()
      expect(mockLoggerWarn).toHaveBeenCalled()
      expect(mockLoggerError).not.toHaveBeenCalled()
    })

    it('redacts client_secret and token on failure (CWE-532)', async () => {
      mockPost.mockResolvedValue({ data: { access_token: 'li+tok' } })
      mockGet.mockRejectedValue(
        new Error('secret=test-linkedin-client-secret token=li+tok code=li-code'),
      )

      const { verify } = await import('../verify.js')
      await expect(verify('li-code')).rejects.toThrow(
        'secret=[REDACTED] token=[REDACTED] code=[REDACTED]',
      )
      for (const call of mockLoggerError.mock.calls) {
        expect(JSON.stringify(call)).not.toContain('test-linkedin-client-secret')
        expect(JSON.stringify(call)).not.toContain('li+tok')
      }
    })
  })

  describe('getAuthorizeUrl', () => {
    it('builds LinkedIn OIDC authorize URL without PKCE params', async () => {
      const { getAuthorizeUrl } = await import('../authorize.js')
      const raw = getAuthorizeUrl({
        redirectUri: 'https://www.molecule.dev',
        state: 'state-li',
        codeChallenge: 'ignored-challenge',
        codeChallengeMethod: 'S256',
      })
      expect(raw).not.toBeNull()
      const url = new URL(raw!)
      expect(url.origin + url.pathname).toBe('https://www.linkedin.com/oauth/v2/authorization')
      expect(url.searchParams.get('client_id')).toBe('test-linkedin-client-id')
      expect(url.searchParams.get('redirect_uri')).toBe('https://www.molecule.dev')
      expect(url.searchParams.get('response_type')).toBe('code')
      expect(url.searchParams.get('scope')).toBe('openid profile email')
      expect(url.searchParams.get('state')).toBe('state-li')
      expect(url.searchParams.has('code_challenge')).toBe(false)
      expect(url.searchParams.has('code_challenge_method')).toBe(false)
    })

    it('returns null when OAUTH_LINKEDIN_CLIENT_ID is unset', async () => {
      delete process.env.OAUTH_LINKEDIN_CLIENT_ID
      const { getAuthorizeUrl } = await import('../authorize.js')
      expect(getAuthorizeUrl({ state: 's' })).toBeNull()
    })
  })

  describe('index exports and secrets', () => {
    it('exports serverName, verify, getAuthorizeUrl and registers secrets', async () => {
      const { getSecretDefinition } = await import('@molecule/api-secrets')
      const exports = await import('../index.js')
      expect(exports.serverName).toBe('linkedin')
      expect(exports.verify).toBeDefined()
      expect(exports.getAuthorizeUrl).toBeDefined()
      expect(getSecretDefinition('OAUTH_LINKEDIN_CLIENT_ID')).toBeDefined()
      expect(getSecretDefinition('OAUTH_LINKEDIN_CLIENT_SECRET')).toBeDefined()
    })
  })
})
