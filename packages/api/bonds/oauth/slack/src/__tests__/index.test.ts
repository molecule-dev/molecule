/**
 * Tests for Slack OAuth (Sign in with Slack OpenID Connect) provider.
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

describe('Slack OAuth Provider', () => {
  const originalEnv = process.env

  beforeEach(() => {
    vi.clearAllMocks()
    process.env = { ...originalEnv }
    process.env.OAUTH_SLACK_CLIENT_ID = 'test-slack-client-id'
    process.env.OAUTH_SLACK_CLIENT_SECRET = 'test-slack-client-secret'
    process.env.APP_ORIGIN = 'http://localhost:3000'
  })

  afterEach(() => {
    process.env = originalEnv
    vi.resetModules()
  })

  describe('serverName', () => {
    it('should be "slack"', async () => {
      const { serverName } = await import('../verify.js')
      expect(serverName).toBe('slack')
    })
  })

  describe('verify', () => {
    it('verifies OIDC code and returns normalized Slack user props', async () => {
      mockPost.mockResolvedValue({
        data: {
          ok: true,
          access_token: 'test-slack-access-token',
          token_type: 'Bearer',
          id_token: 'header.payload.sig',
        },
      })

      mockGet.mockResolvedValue({
        data: {
          ok: true,
          sub: 'U0R7JM',
          'https://slack.com/user_id': 'U0R7JM',
          'https://slack.com/team_id': 'T0R7GR',
          name: 'Ada Lovelace',
          email: 'ada@example.com',
          email_verified: true,
          picture: 'https://avatars.slack-edge.com/ada-512.png',
        },
      })

      const { verify } = await import('../verify.js')
      const result = await verify('test-code', 'test-verifier')

      expect(mockPost).toHaveBeenCalledWith(
        'https://slack.com/api/openid.connect.token',
        'client_id=test-slack-client-id&client_secret=test-slack-client-secret&code=test-code&code_verifier=test-verifier&grant_type=authorization_code&redirect_uri=http%3A%2F%2Flocalhost%3A3000',
        {
          headers: {
            accept: 'application/json',
            'content-type': 'application/x-www-form-urlencoded',
          },
          redirect: 'error',
          timeout: 15000,
        },
      )

      expect(mockGet).toHaveBeenCalledWith('https://slack.com/api/openid.connect.userInfo', {
        headers: {
          accept: 'application/json',
          authorization: 'Bearer test-slack-access-token',
        },
        redirect: 'error',
        timeout: 15000,
      })

      expect(result).toEqual({
        username: 'ada@example.com@slack',
        name: 'Ada Lovelace',
        avatar: 'https://avatars.slack-edge.com/ada-512.png',
        email: 'ada@example.com',
        emailVerified: true,
        oauthServer: 'slack',
        oauthId: 'U0R7JM',
        oauthData: {
          ok: true,
          sub: 'U0R7JM',
          'https://slack.com/user_id': 'U0R7JM',
          'https://slack.com/team_id': 'T0R7GR',
          name: 'Ada Lovelace',
          email: 'ada@example.com',
          email_verified: true,
          picture: 'https://avatars.slack-edge.com/ada-512.png',
        },
      })
    })

    it('reports emailVerified=false when Slack email is unverified and falls back to Slack namespaced image', async () => {
      mockPost.mockResolvedValue({ data: { ok: true, access_token: 'tok' } })
      mockGet.mockResolvedValue({
        data: {
          ok: true,
          sub: 'U12345',
          given_name: 'Grace',
          family_name: 'Hopper',
          email: 'grace@example.com',
          email_verified: false,
          'https://slack.com/user_image_512': 'https://avatars.slack-edge.com/grace-512.png',
        },
      })

      const { verify } = await import('../verify.js')
      const result = await verify('code')
      expect(result).not.toBeNull()
      expect(result!.name).toBe('Grace Hopper')
      expect(result!.email).toBe('grace@example.com')
      expect(result!.emailVerified).toBe(false)
      expect(result!.avatar).toBe('https://avatars.slack-edge.com/grace-512.png')
    })

    it('returns null on Slack HTTP 200 { ok: false, error: "invalid_code" } without calling userInfo', async () => {
      mockPost.mockResolvedValue({ data: { ok: false, error: 'invalid_code' } })

      const { verify } = await import('../verify.js')
      const result = await verify('expired-code')
      expect(result).toBeNull()
      expect(mockGet).not.toHaveBeenCalled()
      expect(mockLoggerWarn).toHaveBeenCalled()
      expect(mockLoggerError).not.toHaveBeenCalled()
      expect(mockFailure).toHaveBeenCalledExactlyOnceWith({
        bond: 'oauth-slack',
        operation: 'exchangeCodeForTokens',
        error: expect.objectContaining({ name: 'OAuthGrantRejected' }),
      })
    })

    it('returns null on HTTP 400 invalid_grant without calling userInfo', async () => {
      mockPost.mockRejectedValue({
        response: { status: 400, data: { ok: false, error: 'invalid_grant' } },
      })

      const { verify } = await import('../verify.js')
      const result = await verify('replayed-code')
      expect(result).toBeNull()
      expect(mockGet).not.toHaveBeenCalled()
      expect(mockFailure).toHaveBeenCalledExactlyOnceWith({
        bond: 'oauth-slack',
        operation: 'exchangeCodeForTokens',
        error: expect.objectContaining({ name: 'OAuthGrantRejected' }),
      })
    })

    it('throws OAuthConfigurationError on Slack invalid_client rejection', async () => {
      mockPost.mockResolvedValue({ data: { ok: false, error: 'invalid_client' } })

      const { verify } = await import('../verify.js')
      await expect(verify('code')).rejects.toThrow(/configuration rejected/)
      expect(mockFailure).toHaveBeenCalledWith({
        bond: 'oauth-slack',
        operation: 'exchangeCodeForTokens',
        error: expect.objectContaining({ name: 'OAuthConfigurationError' }),
      })
    })

    it('rejects a userInfo response with ok=false or missing sub', async () => {
      mockPost.mockResolvedValue({ data: { ok: true, access_token: 'tok' } })
      mockGet.mockResolvedValue({ data: { ok: false, error: 'invalid_auth' } })

      const { verify } = await import('../verify.js')
      await expect(verify('code')).rejects.toThrow(/userInfo request was rejected/)

      mockGet.mockResolvedValue({ data: { ok: true, sub: '' } })
      await expect(verify('code')).rejects.toThrow(/valid user ID/)
    })

    it('redacts client_secret, code, verifier, and token on failure (CWE-532)', async () => {
      mockPost.mockResolvedValue({ data: { ok: true, access_token: 'secret+tok' } })
      mockGet.mockRejectedValue(
        new Error('client_secret=test-slack-client-secret token=secret+tok verifier=pkce%2Bv'),
      )

      const { verify } = await import('../verify.js')
      await expect(verify('my-code', 'pkce+v')).rejects.toThrow(
        'client_secret=[REDACTED] token=[REDACTED] verifier=[REDACTED]',
      )
      for (const call of mockLoggerError.mock.calls) {
        expect(JSON.stringify(call)).not.toContain('test-slack-client-secret')
        expect(JSON.stringify(call)).not.toContain('secret+tok')
      }
    })

    it('throws when client ID or secret is missing', async () => {
      delete process.env.OAUTH_SLACK_CLIENT_SECRET
      const { verify } = await import('../verify.js')
      await expect(verify('code')).rejects.toThrow(/client ID and secret are required/)
      expect(mockPost).not.toHaveBeenCalled()
    })
  })

  describe('getAuthorizeUrl', () => {
    it('builds Slack OIDC authorize URL with state, scopes, redirect_uri, and PKCE', async () => {
      const { getAuthorizeUrl } = await import('../authorize.js')
      const raw = getAuthorizeUrl({
        redirectUri: 'https://www.molecule.dev',
        state: 'state-123',
        codeChallenge: 'chal-456',
        codeChallengeMethod: 'S256',
      })
      expect(raw).not.toBeNull()
      const url = new URL(raw!)
      expect(url.origin + url.pathname).toBe('https://slack.com/openid/connect/authorize')
      expect(url.searchParams.get('client_id')).toBe('test-slack-client-id')
      expect(url.searchParams.get('redirect_uri')).toBe('https://www.molecule.dev')
      expect(url.searchParams.get('response_type')).toBe('code')
      expect(url.searchParams.get('scope')).toBe('openid profile email')
      expect(url.searchParams.get('state')).toBe('state-123')
      expect(url.searchParams.get('code_challenge')).toBe('chal-456')
      expect(url.searchParams.get('code_challenge_method')).toBe('S256')
    })

    it('returns null when OAUTH_SLACK_CLIENT_ID is unset', async () => {
      delete process.env.OAUTH_SLACK_CLIENT_ID
      const { getAuthorizeUrl } = await import('../authorize.js')
      expect(getAuthorizeUrl({ state: 's' })).toBeNull()
    })

    it('rejects empty state and non-HTTP authorize endpoints', async () => {
      const { getAuthorizeUrl } = await import('../authorize.js')
      expect(() => getAuthorizeUrl({ state: ' ' })).toThrow(/state/)
      process.env.OAUTH_SLACK_AUTHORIZE_URL = 'file:///oauth'
      expect(() => getAuthorizeUrl({ state: 'ok' })).toThrow(/endpoint/)
    })
  })

  describe('index exports and secrets', () => {
    it('exports serverName, verify, getAuthorizeUrl and registers secrets', async () => {
      const { getSecretDefinition } = await import('@molecule/api-secrets')
      const exports = await import('../index.js')
      expect(exports.serverName).toBe('slack')
      expect(exports.verify).toBeDefined()
      expect(exports.getAuthorizeUrl).toBeDefined()
      expect(getSecretDefinition('OAUTH_SLACK_CLIENT_ID')).toBeDefined()
      expect(getSecretDefinition('OAUTH_SLACK_CLIENT_SECRET')).toBeDefined()
    })
  })
})
