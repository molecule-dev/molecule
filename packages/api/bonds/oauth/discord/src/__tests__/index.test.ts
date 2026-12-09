/**
 * Tests for Discord OAuth provider.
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

describe('Discord OAuth Provider', () => {
  const originalEnv = process.env

  beforeEach(() => {
    vi.clearAllMocks()
    process.env = { ...originalEnv }
    process.env.OAUTH_DISCORD_CLIENT_ID = 'test-discord-client-id'
    process.env.OAUTH_DISCORD_CLIENT_SECRET = 'test-discord-client-secret'
    process.env.APP_ORIGIN = 'http://localhost:3000'
  })

  afterEach(() => {
    process.env = originalEnv
    vi.resetModules()
  })

  describe('serverName', () => {
    it('should be "discord"', async () => {
      const { serverName } = await import('../verify.js')
      expect(serverName).toBe('discord')
    })
  })

  describe('verify', () => {
    it('verifies OAuth code and returns normalized Discord user props', async () => {
      mockPost.mockResolvedValue({
        data: {
          access_token: 'discord-access-token',
          token_type: 'Bearer',
          scope: 'identify email',
        },
      })

      mockGet.mockResolvedValue({
        data: {
          id: '852892297661906993',
          username: 'octocat',
          global_name: 'Octo Cat',
          avatar: 'a_abc123',
          email: 'octo@example.com',
          verified: true,
        },
      })

      const { verify } = await import('../verify.js')
      const result = await verify('test-code', 'test-verifier')

      expect(mockPost).toHaveBeenCalledWith(
        'https://discord.com/api/oauth2/token',
        'client_id=test-discord-client-id&client_secret=test-discord-client-secret&code=test-code&code_verifier=test-verifier&grant_type=authorization_code&redirect_uri=http%3A%2F%2Flocalhost%3A3000',
        {
          headers: {
            accept: 'application/json',
            'content-type': 'application/x-www-form-urlencoded',
          },
          redirect: 'error',
          timeout: 15000,
        },
      )

      expect(mockGet).toHaveBeenCalledWith('https://discord.com/api/users/@me', {
        headers: {
          accept: 'application/json',
          authorization: 'Bearer discord-access-token',
        },
        redirect: 'error',
        timeout: 15000,
      })

      expect(result).toEqual({
        username: 'octocat@discord',
        name: 'Octo Cat',
        avatar: 'https://cdn.discordapp.com/avatars/852892297661906993/a_abc123.png',
        email: 'octo@example.com',
        emailVerified: true,
        oauthServer: 'discord',
        oauthId: '852892297661906993',
        oauthData: {
          id: '852892297661906993',
          username: 'octocat',
          global_name: 'Octo Cat',
          avatar: 'a_abc123',
          email: 'octo@example.com',
          verified: true,
        },
      })
    })

    it('reports emailVerified=false when Discord email is unverified', async () => {
      mockPost.mockResolvedValue({ data: { access_token: 'tok' } })
      mockGet.mockResolvedValue({
        data: {
          id: '12345',
          username: 'unverified_user',
          email: 'unverified@example.com',
          verified: false,
        },
      })

      const { verify } = await import('../verify.js')
      const result = await verify('code')
      expect(result).not.toBeNull()
      expect(result!.email).toBe('unverified@example.com')
      expect(result!.emailVerified).toBe(false)
      expect(result!.avatar).toBeUndefined()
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
      expect(mockFailure).toHaveBeenCalledExactlyOnceWith({
        bond: 'oauth-discord',
        operation: 'exchangeCodeForTokens',
        error: expect.objectContaining({ name: 'OAuthGrantRejected' }),
      })
    })

    it('returns null when 200 token response has no access_token', async () => {
      mockPost.mockResolvedValue({ data: { error: 'invalid_grant' } })

      const { verify } = await import('../verify.js')
      const result = await verify('bad-code')
      expect(result).toBeNull()
      expect(mockGet).not.toHaveBeenCalled()
    })

    it('rejects a profile with no valid user ID', async () => {
      mockPost.mockResolvedValue({ data: { access_token: 'tok' } })
      mockGet.mockResolvedValue({ data: { id: '' } })

      const { verify } = await import('../verify.js')
      await expect(verify('code')).rejects.toThrow(/valid user ID/)
    })

    it('redacts client_secret, code, verifier, and token on failure (CWE-532)', async () => {
      mockPost.mockResolvedValue({ data: { access_token: 'secret+tok' } })
      mockGet.mockRejectedValue(
        new Error('client_secret=test-discord-client-secret token=secret+tok verifier=pkce%2Bv'),
      )

      const { verify } = await import('../verify.js')
      await expect(verify('my-code', 'pkce+v')).rejects.toThrow(
        'client_secret=[REDACTED] token=[REDACTED] verifier=[REDACTED]',
      )
      for (const call of mockLoggerError.mock.calls) {
        expect(JSON.stringify(call)).not.toContain('test-discord-client-secret')
        expect(JSON.stringify(call)).not.toContain('secret+tok')
      }
    })

    it('throws when client ID or secret is missing', async () => {
      delete process.env.OAUTH_DISCORD_CLIENT_SECRET
      const { verify } = await import('../verify.js')
      await expect(verify('code')).rejects.toThrow(/client ID and secret are required/)
      expect(mockPost).not.toHaveBeenCalled()
    })
  })

  describe('getAuthorizeUrl', () => {
    it('builds Discord authorize URL with state, scopes, redirect_uri, and PKCE', async () => {
      const { getAuthorizeUrl } = await import('../authorize.js')
      const raw = getAuthorizeUrl({
        redirectUri: 'https://www.molecule.dev',
        state: 'state-123',
        codeChallenge: 'chal-456',
        codeChallengeMethod: 'S256',
      })
      expect(raw).not.toBeNull()
      const url = new URL(raw!)
      expect(url.origin + url.pathname).toBe('https://discord.com/oauth2/authorize')
      expect(url.searchParams.get('client_id')).toBe('test-discord-client-id')
      expect(url.searchParams.get('redirect_uri')).toBe('https://www.molecule.dev')
      expect(url.searchParams.get('response_type')).toBe('code')
      expect(url.searchParams.get('scope')).toBe('identify email')
      expect(url.searchParams.get('state')).toBe('state-123')
      expect(url.searchParams.get('code_challenge')).toBe('chal-456')
      expect(url.searchParams.get('code_challenge_method')).toBe('S256')
    })

    it('returns null when OAUTH_DISCORD_CLIENT_ID is unset', async () => {
      delete process.env.OAUTH_DISCORD_CLIENT_ID
      const { getAuthorizeUrl } = await import('../authorize.js')
      expect(getAuthorizeUrl({ state: 's' })).toBeNull()
    })

    it('rejects empty state and non-HTTP authorize endpoints', async () => {
      const { getAuthorizeUrl } = await import('../authorize.js')
      expect(() => getAuthorizeUrl({ state: ' ' })).toThrow(/state/)
      process.env.OAUTH_DISCORD_AUTHORIZE_URL = 'file:///oauth'
      expect(() => getAuthorizeUrl({ state: 'ok' })).toThrow(/endpoint/)
    })
  })

  describe('index exports and secrets', () => {
    it('exports serverName, verify, getAuthorizeUrl and registers secrets', async () => {
      const { getSecretDefinition } = await import('@molecule/api-secrets')
      const exports = await import('../index.js')
      expect(exports.serverName).toBe('discord')
      expect(exports.verify).toBeDefined()
      expect(exports.getAuthorizeUrl).toBeDefined()
      expect(getSecretDefinition('OAUTH_DISCORD_CLIENT_ID')).toBeDefined()
      expect(getSecretDefinition('OAUTH_DISCORD_CLIENT_SECRET')).toBeDefined()
    })
  })
})
