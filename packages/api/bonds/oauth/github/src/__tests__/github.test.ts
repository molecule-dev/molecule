/**
 * Tests for GitHub OAuth provider.
 *
 * @module
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Mock @molecule/api-http before importing the module
const mockPost = vi.fn()
const mockGet = vi.fn()
const mockLoggerError = vi.fn()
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
    warn: vi.fn(),
    error: mockLoggerError,
  }),
}))

vi.mock('@molecule/api-oauth', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  // Type exports only, no runtime values needed
}))

describe('GitHub OAuth Provider', () => {
  const originalEnv = process.env

  beforeEach(() => {
    vi.clearAllMocks()
    process.env = { ...originalEnv }
    process.env.OAUTH_GITHUB_CLIENT_ID = 'test-github-client-id'
    process.env.OAUTH_GITHUB_CLIENT_SECRET = 'test-github-client-secret'
    process.env.APP_ORIGIN = 'http://localhost:3000'
  })

  afterEach(() => {
    process.env = originalEnv
    vi.resetModules()
  })

  describe('serverName', () => {
    it('should be "github"', async () => {
      const { serverName } = await import('../provider.js')
      expect(serverName).toBe('github')
    })
  })

  describe('verify', () => {
    it('should verify OAuth code and return user props', async () => {
      mockPost.mockResolvedValue({
        data: {
          access_token: 'test-access-token',
          token_type: 'bearer',
          scope: 'user',
        },
      })

      mockGet.mockImplementation(async (url: string) => {
        if (url === 'https://api.github.com/user/emails') {
          return {
            data: [
              { email: 'public@example.com', primary: false, verified: true, visibility: 'public' },
              {
                email: 'testuser@example.com',
                primary: true,
                verified: true,
                visibility: 'private',
              },
            ],
          }
        }
        return {
          data: {
            id: 12345,
            login: 'testuser',
            name: 'Test User',
            bio: 'Building things.',
            avatar_url: 'https://avatars.githubusercontent.com/u/12345',
            email: 'public@example.com',
          },
        }
      })

      const { verify } = await import('../provider.js')

      const result = await verify('test-auth-code')

      expect(mockPost).toHaveBeenCalledWith(
        'https://github.com/login/oauth/access_token',
        // RFC 6749 §4.1.3 requires the token-exchange body to be
        // form-encoded, not JSON — this pins the wire format, not just the
        // logical params. `redirect_uri` now defaults to APP_ORIGIN, matching
        // every other bond (was previously omitted entirely).
        'client_id=test-github-client-id&client_secret=test-github-client-secret&code=test-auth-code&grant_type=authorization_code&redirect_uri=http%3A%2F%2Flocalhost%3A3000',
        {
          headers: {
            accept: 'application/json',
            'content-type': 'application/x-www-form-urlencoded',
          },
          redirect: 'error',
          timeout: 15000,
        },
      )

      expect(mockGet).toHaveBeenCalledWith('https://api.github.com/user', {
        headers: {
          accept: 'application/json',
          authorization: 'Bearer test-access-token',
        },
        redirect: 'error',
        timeout: 15000,
      })
      // The user:email scope unlocks the PRIVATE primary address — the public
      // profile email alone is null for most users.
      expect(mockGet).toHaveBeenCalledWith('https://api.github.com/user/emails', {
        headers: {
          accept: 'application/json',
          authorization: 'Bearer test-access-token',
        },
        redirect: 'error',
        timeout: 15000,
      })

      expect(result).toEqual({
        username: 'testuser@github',
        name: 'Test User',
        bio: 'Building things.',
        avatar: 'https://avatars.githubusercontent.com/u/12345',
        // The primary VERIFIED address from /user/emails, not the public one.
        email: 'testuser@example.com',
        emailVerified: true,
        oauthServer: 'github',
        oauthId: '12345',
        oauthData: {
          id: 12345,
          login: 'testuser',
          name: 'Test User',
          bio: 'Building things.',
          avatar_url: 'https://avatars.githubusercontent.com/u/12345',
          email: 'public@example.com',
        },
      })
    })

    it(
      'form-encodes the token request per RFC 6749 §4.1.3 (was: a plain JS object, which ' +
        "@molecule/api-http JSON-encodes and content-types as application/json — GitHub's " +
        'docs support JSON, but form-encoding matches every other molecule.dev OAuth bond)',
      async () => {
        mockPost.mockResolvedValue({
          data: { access_token: 'tok', token_type: 'bearer', scope: 'user' },
        })
        mockGet.mockResolvedValue({ data: { id: 1, login: 'a', email: 'a@b.com' } })

        const { verify } = await import('../provider.js')
        await verify('a-code', 'a-verifier')

        const [, body, options] = mockPost.mock.calls[0] as [
          string,
          unknown,
          { headers: Record<string, string> },
        ]
        expect(typeof body).toBe('string')
        expect(body).not.toMatch(/^\s*\{/)
        expect(options.headers['content-type']).toBe('application/x-www-form-urlencoded')
        const parsed = new URLSearchParams(body as string)
        expect(parsed.get('code')).toBe('a-code')
        expect(parsed.get('code_verifier')).toBe('a-verifier')
        expect(parsed.get('grant_type')).toBe('authorization_code')
      },
    )

    it('should handle code_verifier for PKCE flow', async () => {
      mockPost.mockResolvedValue({
        data: {
          access_token: 'test-access-token',
          token_type: 'bearer',
          scope: 'user',
        },
      })

      mockGet.mockResolvedValue({
        data: {
          id: 12345,
          login: 'testuser',
          email: 'testuser@example.com',
        },
      })

      const { verify } = await import('../provider.js')

      await verify('test-auth-code', 'test-code-verifier')

      const [, body] = mockPost.mock.calls[0] as [string, string]
      expect(new URLSearchParams(body).get('code_verifier')).toBe('test-code-verifier')
    })

    it(
      'accepts a third redirectUri argument and includes redirect_uri in the token exchange ' +
        '(was: ignored entirely — the verify signature was (code, codeVerifier) only, and ' +
        'no redirect_uri was ever sent, which a redirect_uri-enforcing GitHub Enterprise ' +
        'instance or strict proxy would reject with an error unrelated to the real cause)',
      async () => {
        mockPost.mockResolvedValue({
          data: { access_token: 'tok', token_type: 'bearer', scope: 'user' },
        })
        mockGet.mockResolvedValue({ data: { id: 1, login: 'a', email: 'a@b.com' } })

        const { verify } = await import('../provider.js')
        await verify('a-code', undefined, 'https://custom.example.com/callback')

        const [, body] = mockPost.mock.calls[0] as [string, string]
        expect(new URLSearchParams(body).get('redirect_uri')).toBe(
          'https://custom.example.com/callback',
        )
      },
    )

    it('falls back to APP_ORIGIN for redirect_uri when redirectUri is omitted', async () => {
      process.env.APP_ORIGIN = 'https://myapp.example.com'
      vi.resetModules()

      mockPost.mockResolvedValue({
        data: { access_token: 'tok', token_type: 'bearer', scope: 'user' },
      })
      mockGet.mockResolvedValue({ data: { id: 1, login: 'a', email: 'a@b.com' } })

      const { verify } = await import('../provider.js')
      await verify('a-code')

      const [, body] = mockPost.mock.calls[0] as [string, string]
      expect(new URLSearchParams(body).get('redirect_uri')).toBe('https://myapp.example.com')
    })

    it('should handle user without email', async () => {
      mockPost.mockResolvedValue({
        data: {
          access_token: 'test-access-token',
          token_type: 'bearer',
          scope: 'user',
        },
      })

      mockGet.mockResolvedValue({
        data: {
          id: 12345,
          login: 'testuser',
          email: null,
        },
      })

      const { verify } = await import('../provider.js')

      const result = await verify('test-auth-code')

      expect(result).not.toBeNull()
      expect(result!.email).toBeUndefined()
      expect(result!.username).toBe('testuser@github')
      // No public email → cannot affirm verification → unverified default.
      expect(result!.emailVerified).toBe(false)
    })

    it('rejects a provider profile without a valid user ID', async () => {
      mockPost.mockResolvedValue({
        data: {
          access_token: 'test-access-token',
          token_type: 'bearer',
          scope: 'user',
        },
      })

      mockGet.mockResolvedValue({
        data: {
          id: null,
          login: 'testuser',
          email: 'testuser@example.com',
        },
      })

      const { verify } = await import('../provider.js')

      await expect(verify('test-auth-code')).rejects.toThrow(/valid user ID/)
      expect(mockFailure).toHaveBeenCalledExactlyOnceWith({
        bond: 'oauth-github',
        operation: 'getUserInfo',
        error: expect.any(Error),
      })
    })

    it('reports an invalid bearer header before calling userinfo', async () => {
      mockPost.mockResolvedValueOnce({ data: { access_token: 'invalid\nvalue' } })
      const { verify } = await import('../provider.js')
      await expect(verify('auth-code')).rejects.toThrow()
      expect(mockGet).not.toHaveBeenCalled()
      expect(mockFailure).toHaveBeenCalledExactlyOnceWith({
        bond: 'oauth-github',
        operation: 'exchangeCodeForTokens',
        error: expect.any(Error),
      })
    })

    it('redacts the bearer token and PKCE verifier on profile failure', async () => {
      mockPost.mockResolvedValueOnce({ data: { access_token: 'access+token' } })
      mockGet.mockRejectedValueOnce(new Error('header=access+token verifier=pkce%2Btest'))
      const { verify } = await import('../provider.js')
      await expect(verify('auth-code', 'pkce+test')).rejects.toThrow(
        'header=[REDACTED] verifier=[REDACTED]',
      )
      expect(mockFailure).toHaveBeenCalledExactlyOnceWith({
        bond: 'oauth-github',
        operation: 'getUserInfo',
        error: expect.objectContaining({
          name: 'OAuthTransportError',
          message: 'OAuth provider request failed',
        }),
      })
    })

    it('reports a rejected token response before returning null', async () => {
      mockPost.mockResolvedValueOnce({ data: {} })
      const { verify } = await import('../provider.js')
      await expect(verify('auth-code')).resolves.toBeNull()
      expect(mockFailure).toHaveBeenCalledExactlyOnceWith({
        bond: 'oauth-github',
        operation: 'exchangeCodeForTokens',
        error: expect.any(Error),
      })
    })

    it('distinguishes a rejected code, a malformed response and a transport failure', async () => {
      const { verify } = await import('../provider.js')
      mockPost
        .mockResolvedValueOnce({ data: { error: 'bad_verification_code' } })
        .mockResolvedValueOnce({ data: {} })
        .mockRejectedValueOnce(new Error('private vendor text'))
      await expect(verify('auth-code')).resolves.toBeNull()
      await expect(verify('auth-code')).resolves.toBeNull()
      await expect(verify('auth-code')).rejects.toThrow()
      expect(mockFailure.mock.calls.map(([event]) => [event.operation, event.error.name])).toEqual([
        ['exchangeCodeForTokens', 'OAuthGrantRejected'],
        ['exchangeCodeForTokens', 'OAuthResponseError'],
        ['exchangeCodeForTokens', 'OAuthTransportError'],
      ])
    })

    it('should handle token exchange failure', async () => {
      mockPost.mockRejectedValue(new Error('Invalid code'))

      const { verify } = await import('../provider.js')

      await expect(verify('invalid-code')).rejects.toThrow('Invalid code')
    })

    it('returns null (NOT a throw) when GitHub rejects the code in a 200 body', async () => {
      // GitHub's token endpoint responds HTTP 200 with the failure in the
      // body for a bad/forged/expired code — the provider affirmatively
      // rejecting the code. Per the OAuthVerifier contract that is a `null`
      // return (consumer responds 403), never a throw (which would surface
      // as a misleading 500).
      mockPost.mockResolvedValue({
        data: {
          error: 'bad_verification_code',
          error_description: 'The code passed is incorrect or expired.',
        },
      })

      const { verify } = await import('../provider.js')

      const result = await verify('forged-code')

      expect(result).toBeNull()
      // The user-info endpoint must never be hit with `Bearer undefined`.
      expect(mockGet).not.toHaveBeenCalled()
      expect(mockLoggerError).not.toHaveBeenCalled()
    })

    it('should handle user info fetch failure', async () => {
      mockPost.mockResolvedValue({
        data: {
          access_token: 'test-access-token',
          token_type: 'bearer',
          scope: 'user',
        },
      })

      mockGet.mockRejectedValue(new Error('User not found'))

      const { verify } = await import('../provider.js')

      await expect(verify('test-auth-code')).rejects.toThrow('User not found')
    })

    it('should handle API rate limiting', async () => {
      mockPost.mockResolvedValue({
        data: {
          access_token: 'test-access-token',
          token_type: 'bearer',
          scope: 'user',
        },
      })

      mockGet.mockRejectedValue({
        response: {
          status: 429,
          data: { message: 'Rate limit exceeded' },
        },
      })

      const { verify } = await import('../provider.js')

      await expect(verify('test-auth-code')).rejects.toBeDefined()
    })

    it('should handle unauthorized access token', async () => {
      mockPost.mockResolvedValue({
        data: {
          access_token: 'invalid-token',
          token_type: 'bearer',
          scope: 'user',
        },
      })

      mockGet.mockRejectedValue({
        response: {
          status: 401,
          data: { message: 'Bad credentials' },
        },
      })

      const { verify } = await import('../provider.js')

      await expect(verify('test-auth-code')).rejects.toBeDefined()
    })

    it('should honour OAUTH_GITHUB_TOKEN_URL / OAUTH_GITHUB_USER_URL overrides', async () => {
      process.env.OAUTH_GITHUB_TOKEN_URL = 'http://127.0.0.1:9999/token'
      process.env.OAUTH_GITHUB_USER_URL = 'http://127.0.0.1:9999/user'

      mockPost.mockResolvedValue({
        data: { access_token: 'mock-token', token_type: 'bearer', scope: 'user' },
      })
      mockGet.mockResolvedValue({
        data: { id: 999, login: 'mockuser', email: 'mock@example.com' },
      })

      const { verify } = await import('../provider.js')
      await verify('mock-auth-code')

      const [, postBody] = mockPost.mock.calls[0] as [string, string]
      expect(new URLSearchParams(postBody).get('code')).toBe('mock-auth-code')
      expect(mockGet).toHaveBeenCalledWith(
        'http://127.0.0.1:9999/user',
        expect.objectContaining({
          headers: expect.objectContaining({ authorization: 'Bearer mock-token' }),
        }),
      )
    })
  })

  describe('verify error logging (CWE-532 — no secret leak)', () => {
    /** Collect every string surfaced through logger.error / thrown error. */
    const loggedStrings = (): string[] =>
      mockLoggerError.mock.calls.flat().map((arg) => {
        if (typeof arg === 'string') return arg
        if (arg instanceof Error) return `${arg.message} ${JSON.stringify(arg)}`
        return JSON.stringify(arg)
      })

    it('redacts client_secret from logged output and the rethrown error on token-exchange failure', async () => {
      // Simulate the HttpError @molecule/api-http throws: its message carries
      // the secret, and the token POST body / auth header are attached.
      const leak = Object.assign(
        new Error('token exchange failed for client_secret=test-github-client-secret'),
        {
          request: {
            url: 'https://github.com/login/oauth/access_token',
            method: 'POST',
            body: { client_secret: 'test-github-client-secret', code: 'attacker-code' },
            headers: { authorization: 'Basic dGVzdA==' },
          },
          response: { status: 400, data: { error: 'invalid_grant' } },
        },
      )
      mockPost.mockRejectedValue(leak)

      const { verify } = await import('../provider.js')

      let thrown: unknown
      await expect(
        verify('attacker-code').catch((error: unknown) => {
          thrown = error
          throw error
        }),
      ).rejects.toBeDefined()

      // Nothing handed to logger.error may contain the secret.
      for (const s of loggedStrings()) {
        expect(s).not.toContain('test-github-client-secret')
      }
      // The prefix is still logged so failures remain diagnosable.
      expect(loggedStrings().some((s) => s.includes('GitHub OAuth verify error'))).toBe(true)

      // The rethrown error must be the scrubbed copy: no attached request body
      // and no secret anywhere in its serialization.
      expect((thrown as { request?: unknown }).request).toBeUndefined()
      expect(`${(thrown as Error).message} ${JSON.stringify(thrown)}`).not.toContain(
        'test-github-client-secret',
      )
    })

    it('still resolves a legitimate verify without logging an error', async () => {
      mockPost.mockResolvedValue({
        data: { access_token: 'tok', token_type: 'bearer', scope: 'user' },
      })
      mockGet.mockResolvedValue({
        data: { id: 7, login: 'legit', email: 'legit@example.com' },
      })

      const { verify } = await import('../provider.js')
      const result = await verify('good-code')

      expect(result).not.toBeNull()
      expect(result!.username).toBe('legit@github')
      expect(mockLoggerError).not.toHaveBeenCalled()
    })
  })

  describe('getAuthorizeUrl', () => {
    it('requires a nonempty state', async () => {
      const { getAuthorizeUrl } = await import('../provider.js')
      expect(() => getAuthorizeUrl({ state: ' ' })).toThrow(/state/)
    })

    it('rejects a non-HTTP authorize endpoint', async () => {
      process.env.OAUTH_GITHUB_AUTHORIZE_URL = 'file:///oauth'
      const { getAuthorizeUrl } = await import('../provider.js')
      expect(() => getAuthorizeUrl({ state: 'valid-state' })).toThrow(/endpoint/)
    })

    it('builds the GitHub authorize URL with client_id, state, redirect_uri, scopes, and PKCE', async () => {
      const { getAuthorizeUrl } = await import('../provider.js')

      const raw = getAuthorizeUrl({
        redirectUri: 'http://localhost:5173/login',
        state: 'state-abc',
        codeChallenge: 'challenge-xyz',
        codeChallengeMethod: 'S256',
      })

      expect(raw).not.toBeNull()
      const url = new URL(raw!)
      expect(url.origin + url.pathname).toBe('https://github.com/login/oauth/authorize')
      expect(url.searchParams.get('client_id')).toBe('test-github-client-id')
      expect(url.searchParams.get('redirect_uri')).toBe('http://localhost:5173/login')
      expect(url.searchParams.get('state')).toBe('state-abc')
      expect(url.searchParams.get('scope')).toBe('read:user user:email')
      expect(url.searchParams.get('code_challenge')).toBe('challenge-xyz')
      expect(url.searchParams.get('code_challenge_method')).toBe('S256')
    })

    it('omits redirect_uri when absent so the provider uses its registered callback URL', async () => {
      const { getAuthorizeUrl } = await import('../provider.js')

      const raw = getAuthorizeUrl({ state: 's', codeChallenge: 'c' })

      expect(raw).not.toBeNull()
      expect(new URL(raw!).searchParams.has('redirect_uri')).toBe(false)
    })

    it('defaults the PKCE method to S256 when a challenge is given without one', async () => {
      const { getAuthorizeUrl } = await import('../provider.js')

      const raw = getAuthorizeUrl({ state: 's', codeChallenge: 'c' })

      expect(new URL(raw!).searchParams.get('code_challenge_method')).toBe('S256')
    })

    it('returns null when OAUTH_GITHUB_CLIENT_ID is unset (unconfigured, not a crash)', async () => {
      delete process.env.OAUTH_GITHUB_CLIENT_ID

      const { getAuthorizeUrl } = await import('../provider.js')

      expect(getAuthorizeUrl({ state: 's' })).toBeNull()
    })

    it('honours the OAUTH_GITHUB_AUTHORIZE_URL override (GitHub Enterprise)', async () => {
      process.env.OAUTH_GITHUB_AUTHORIZE_URL = 'https://ghe.example.com/login/oauth/authorize'

      const { getAuthorizeUrl } = await import('../provider.js')

      const raw = getAuthorizeUrl({ state: 's' })
      expect(raw).not.toBeNull()
      expect(raw!.startsWith('https://ghe.example.com/login/oauth/authorize?')).toBe(true)
    })
  })

  describe('index exports', () => {
    it('should export all expected items', async () => {
      const exports = await import('../index.js')

      expect(exports.serverName).toBeDefined()
      expect(exports.verify).toBeDefined()
    })
  })

  describe('email capture (GET /user/emails — the user:email scope)', () => {
    /** Wire /user → profile with NO public email, /user/emails → the list. */
    const wire = async (emails: unknown, profileEmail?: string) => {
      mockPost.mockResolvedValue({
        data: { access_token: 'tok', token_type: 'bearer', scope: 'read:user user:email' },
      })
      mockGet.mockImplementation(async (url: string) => {
        if (url === 'https://api.github.com/user/emails') return { data: emails }
        return { data: { id: 7, login: 'u', ...(profileEmail ? { email: profileEmail } : {}) } }
      })
      return (await import('../provider.js')).verify('c')
    }

    it('prefers the primary VERIFIED address (most users: the private primary)', async () => {
      const r = await wire([
        { email: 'secondary@example.com', primary: false, verified: true },
        { email: 'primary@example.com', primary: true, verified: true },
      ])
      expect(r?.email).toBe('primary@example.com')
      expect(r?.emailVerified).toBe(true)
    })

    it('falls back to the first VERIFIED address when the primary is unverified', async () => {
      const r = await wire([
        { email: 'primary-unverified@example.com', primary: true, verified: false },
        { email: 'verified-other@example.com', primary: false, verified: true },
      ])
      expect(r?.email).toBe('verified-other@example.com')
      expect(r?.emailVerified).toBe(true)
    })

    it('requires a boolean verified flag from the email endpoint', async () => {
      expect(
        (await wire([{ email: 'user@example.com', primary: true, verified: 'false' }]))
          ?.emailVerified,
      ).toBe(false)
    })

    it('returns NO email when nothing anywhere is verified', async () => {
      const r = await wire([{ email: 'x@example.com', primary: true, verified: false }])
      expect(r).toBeTruthy()
      expect(r!.email).toBeUndefined()
      expect(r?.emailVerified).toBe(false)
    })

    it('falls back to the public profile email when /user/emails fails (403 legacy scope, GHE, transient) — and never throws', async () => {
      mockPost.mockResolvedValue({
        data: { access_token: 'tok', token_type: 'bearer', scope: 'read:user' },
      })
      mockGet.mockImplementation(async (url: string) => {
        if (url === 'https://api.github.com/user/emails')
          throw Object.assign(new Error('Request failed with status code 403'), {
            response: { status: 403 },
          })
        return { data: { id: 7, login: 'u', email: 'public@example.com' } }
      })
      const { verify } = await import('../provider.js')
      const r = await verify('c')
      expect(mockFailure).toHaveBeenCalledExactlyOnceWith({
        bond: 'oauth-github',
        operation: 'getEmails',
        error: expect.any(Error),
      })
      expect(r?.email).toBe('public@example.com')
      expect(r?.emailVerified).toBe(true) // public profile emails are verified by construction
    })

    it('continues with no email at all when both sources are empty (no throw)', async () => {
      const r = await wire([])
      expect(r).toBeTruthy()
      expect(r!.email).toBeUndefined()
      expect(r?.emailVerified).toBe(false)
    })
  })
})

describe('secret definitions', () => {
  it('registers secret definitions in @molecule/api-secrets on import', async () => {
    const { getSecretDefinition } = await import('@molecule/api-secrets')
    await import('../index.js')
    expect(getSecretDefinition('OAUTH_GITHUB_CLIENT_ID')).toBeDefined()
  })
})
