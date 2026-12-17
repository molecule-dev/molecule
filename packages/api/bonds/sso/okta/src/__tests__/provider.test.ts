/**
 * Tests for the Okta SSO provider: secrets, the authorization URL (routing,
 * PKCE, nonce, scopes), the code exchange end to end (token, ID-token
 * verification, userinfo), errors, and the wiring with `@molecule/api-sso`.
 *
 * @module
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

import { trackBondFailure } from '@molecule/api-analytics'
import { unbond } from '@molecule/api-bond'
import { getSecretDefinition } from '@molecule/api-secrets'
import * as sso from '@molecule/api-sso'

import * as barrel from '../index.js'
import {
  clearOktaJwksCache,
  createPkcePair,
  exchangeCode,
  getAuthorizationUrl,
  OKTA_DEFAULT_SCOPES,
  OktaApiError,
  type OktaAuthorizationUrlParams,
  type OktaExchangeCodeParams,
  provider,
  ssoOktaSecretDefinitions,
  verifyIdToken,
} from '../index.js'
import {
  ACCESS_TOKEN,
  AUTHORIZE_URL,
  CLIENT_ID,
  CLIENT_SECRET,
  DOMAIN,
  failureOf,
  idTokenClaims,
  installOkta,
  jsonResponse,
  mockFetch,
  ORG_ID,
  REDIRECT_URI,
  requestsTo,
  setOktaEnv,
  signJwt,
  TOKEN_URL,
  tokenResponse,
  USER_ID,
  USERINFO_URL,
  userInfoBody,
} from './helpers.js'

const start = {
  redirectUri: REDIRECT_URI,
  state: 'state-abc',
  organizationId: ORG_ID,
}

const finish = { code: 'auth-code-123', redirectUri: REDIRECT_URI }

describe('@molecule/api-sso-okta provider', () => {
  const originalEnv = process.env

  beforeEach(() => {
    vi.resetAllMocks()
    vi.stubGlobal('fetch', mockFetch)
    process.env = { ...originalEnv }
    setOktaEnv()
    clearOktaJwksCache()
    unbond(sso.BOND_TYPE)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    process.env = originalEnv
  })

  describe('secrets', () => {
    it('registers the five Okta secrets with the right required flags', () => {
      expect(ssoOktaSecretDefinitions.map((d) => [d.key, d.required])).toEqual([
        ['OKTA_DOMAIN', true],
        ['OKTA_CLIENT_ID', true],
        ['OKTA_CLIENT_SECRET', true],
        ['OKTA_AUTH_SERVER_ID', false],
        ['OKTA_BASE_URL', false],
      ])
      for (const definition of ssoOktaSecretDefinitions) {
        expect(getSecretDefinition(definition.key)).toEqual(definition)
      }
      expect(getSecretDefinition('OKTA_AUTH_SERVER_ID')?.default).toBe('default')
    })

    it('patterns accept Okta hostnames and server IDs and reject URLs', () => {
      const pattern = (key: string): RegExp =>
        new RegExp(ssoOktaSecretDefinitions.find((d) => d.key === key)?.pattern ?? '(?!)')
      expect(pattern('OKTA_DOMAIN').test(DOMAIN)).toBe(true)
      expect(pattern('OKTA_DOMAIN').test('login.example.co.uk')).toBe(true)
      expect(pattern('OKTA_DOMAIN').test(`https://${DOMAIN}`)).toBe(false)
      expect(pattern('OKTA_DOMAIN').test(`${DOMAIN}/oauth2/default`)).toBe(false)
      expect(pattern('OKTA_AUTH_SERVER_ID').test('default')).toBe(true)
      expect(pattern('OKTA_AUTH_SERVER_ID').test('aus1a2b3c4d5e6f7g8h9')).toBe(true)
      expect(pattern('OKTA_AUTH_SERVER_ID').test('../default')).toBe(false)
    })
  })

  describe('getAuthorizationUrl', () => {
    it('builds /oauth2/default/v1/authorize with the OIDC code-flow parameters', () => {
      const url = new URL(getAuthorizationUrl(start))

      expect(`${url.origin}${url.pathname}`).toBe(AUTHORIZE_URL)
      expect(Object.fromEntries(url.searchParams)).toEqual({
        client_id: CLIENT_ID,
        redirect_uri: REDIRECT_URI,
        response_type: 'code',
        scope: 'openid profile email',
        state: 'state-abc',
      })
      expect(OKTA_DEFAULT_SCOPES).toEqual(['openid', 'profile', 'email'])
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('sends PKCE, nonce, idp (from connectionId) and login_hint', () => {
      const { codeChallenge } = createPkcePair()

      const url = new URL(
        getAuthorizationUrl({
          ...start,
          codeChallenge,
          nonce: 'nonce-xyz',
          connectionId: '0oa1federatedidp',
          domain: 'acme.com',
          loginHint: 'todd@acme.com',
        }),
      )

      expect(url.searchParams.get('code_challenge')).toBe(codeChallenge)
      expect(url.searchParams.get('code_challenge_method')).toBe('S256')
      expect(url.searchParams.get('nonce')).toBe('nonce-xyz')
      expect(url.searchParams.get('idp')).toBe('0oa1federatedidp')
      expect(url.searchParams.get('login_hint')).toBe('todd@acme.com')
      // Okta's authorize endpoint has no organization or domain parameter.
      expect(url.searchParams.has('organization')).toBe(false)
      expect(url.searchParams.has('domain')).toBe(false)
    })

    it('routes with connectionId alone', () => {
      const url = new URL(
        getAuthorizationUrl({ redirectUri: REDIRECT_URI, state: 's', connectionId: '0oa1idp' }),
      )

      expect(url.searchParams.get('idp')).toBe('0oa1idp')
    })

    it('sends state verbatim and the authorization server from the environment', () => {
      process.env.OKTA_AUTH_SERVER_ID = 'aus1a2b3c4d5e6f7g8h9'
      process.env.OKTA_BASE_URL = 'https://login.example.com'

      const url = new URL(getAuthorizationUrl({ ...start, state: ' padded state ' }))

      expect(`${url.origin}${url.pathname}`).toBe(
        'https://login.example.com/oauth2/aus1a2b3c4d5e6f7g8h9/v1/authorize',
      )
      expect(url.searchParams.get('state')).toBe(' padded state ')
    })

    it('always requests openid, once, before custom scopes', () => {
      const url = new URL(getAuthorizationUrl({ ...start, scopes: ['email', 'groups', 'openid'] }))

      expect(url.searchParams.get('scope')).toBe('openid email groups')
    })

    it.each([['open id'], [''], ['a"b'], ['a\\b']])('rejects the scope %j', (scope) => {
      expect(() => getAuthorizationUrl({ ...start, scopes: [scope] })).toThrow(/invalid scope/)
    })

    it('throws on an empty state', () => {
      expect(() => getAuthorizationUrl({ ...start, state: '  ' })).toThrow(TypeError)
    })

    it.each([[''], ['/auth/sso/callback'], ['javascript:alert(1)'], ['not a url']])(
      'throws on the redirectUri %j',
      (redirectUri) => {
        expect(() => getAuthorizationUrl({ ...start, redirectUri })).toThrow(
          /absolute http\(s\) URL of your callback/,
        )
      },
    )

    it('throws without a routing selector', () => {
      expect(() => getAuthorizationUrl({ redirectUri: REDIRECT_URI, state: 's' })).toThrow(
        /needs a routing selector/,
      )
    })

    it('throws when only an email domain is given (Okta cannot route by domain)', () => {
      expect(() =>
        getAuthorizationUrl({ redirectUri: REDIRECT_URI, state: 's', domain: 'acme.com' }),
      ).toThrow(/Okta cannot route a sign-in by email `domain`/)
    })

    it('rejects a PKCE verifier passed as the challenge', () => {
      const { codeVerifier } = createPkcePair()

      expect(() =>
        getAuthorizationUrl({ ...start, codeChallenge: `${codeVerifier}extra` }),
      ).toThrow(/S256 challenge/)
      expect(() => getAuthorizationUrl({ ...start, codeChallenge: '' })).toThrow(/S256 challenge/)
    })

    it('rejects a blank nonce', () => {
      expect(() => getAuthorizationUrl({ ...start, nonce: ' ' })).toThrow(/blank `nonce`/)
    })

    it('needs OKTA_CLIENT_ID and OKTA_DOMAIN but not the client secret', () => {
      delete process.env.OKTA_CLIENT_SECRET
      expect(() => getAuthorizationUrl(start)).not.toThrow()

      delete process.env.OKTA_CLIENT_ID
      expect(() => getAuthorizationUrl(start)).toThrow(
        expect.objectContaining({
          statusCode: 503,
          message: expect.stringContaining('OKTA_CLIENT_ID'),
        }),
      )

      setOktaEnv()
      process.env.OKTA_DOMAIN = `https://${DOMAIN}`
      expect(() => getAuthorizationUrl(start)).toThrow(/OKTA_DOMAIN must be/)
    })
  })

  describe('exchangeCode', () => {
    it('exchanges the code, verifies the ID token, reads userinfo and returns the profile', async () => {
      installOkta()
      const { codeVerifier } = createPkcePair()

      const result = await exchangeCode({ ...finish, codeVerifier })

      expect(result).toEqual({
        accessToken: ACCESS_TOKEN,
        profile: {
          id: USER_ID,
          idpId: USER_ID,
          email: 'john.doe@example.com',
          firstName: 'John',
          lastName: 'Doe',
          groups: ['Everyone', 'Admins'],
          connectionId: ORG_ID,
          connectionType: 'oidc',
          organizationId: ORG_ID,
          rawAttributes: expect.objectContaining({
            sub: USER_ID,
            idp: ORG_ID,
            email_verified: true,
            locale: 'en-US',
          }),
        },
      })

      const [token] = requestsTo('/v1/token')
      expect(token?.url.toString()).toBe(TOKEN_URL)
      expect(token?.init.method).toBe('POST')
      expect(token?.init.redirect).toBe('error')
      expect(token?.headers.get('authorization')).toBe(
        `Basic ${Buffer.from(`${CLIENT_ID}:${CLIENT_SECRET}`).toString('base64')}`,
      )
      expect(Object.fromEntries(new URLSearchParams(String(token?.init.body)))).toEqual({
        grant_type: 'authorization_code',
        code: 'auth-code-123',
        redirect_uri: REDIRECT_URI,
        code_verifier: codeVerifier,
      })

      const [userInfo] = requestsTo('/v1/userinfo')
      expect(userInfo?.url.toString()).toBe(USERINFO_URL)
      expect(userInfo?.init.method).toBe('GET')
      expect(userInfo?.init.redirect).toBe('error')
      expect(userInfo?.headers.get('authorization')).toBe(`Bearer ${ACCESS_TOKEN}`)
      expect(requestsTo('/v1/keys')).toHaveLength(1)
      expect(trackBondFailure).not.toHaveBeenCalled()
    })

    it('sends no code_verifier without PKCE, and checks the nonce when given', async () => {
      installOkta({
        token: () => tokenResponse({ id_token: signJwt(idTokenClaims({ nonce: 'nonce-xyz' })) }),
      })

      const { profile } = await exchangeCode({ ...finish, nonce: 'nonce-xyz' })

      expect(profile.id).toBe(USER_ID)
      const body = new URLSearchParams(String(requestsTo('/v1/token')[0]?.init.body))
      expect(body.has('code_verifier')).toBe(false)
    })

    it('rejects an ID token whose nonce differs', async () => {
      installOkta({
        token: () => tokenResponse({ id_token: signJwt(idTokenClaims({ nonce: 'other' })) }),
      })

      const error = await failureOf(() => exchangeCode({ ...finish, nonce: 'nonce-xyz' }))

      expect(error).toMatchObject({ code: 'invalid_id_token' })
      expect(requestsTo('/v1/userinfo')).toHaveLength(0)
    })

    it('throws a TypeError when the ID token carries a nonce that was not passed', async () => {
      installOkta({
        token: () => tokenResponse({ id_token: signJwt(idTokenClaims({ nonce: 'nonce-xyz' })) }),
      })

      await expect(exchangeCode(finish)).rejects.toThrow(/pass the nonce you stored/)
    })

    it("rejects an ID token with alg 'none' and never reads userinfo", async () => {
      const unsigned = `${Buffer.from(JSON.stringify({ alg: 'none' })).toString('base64url')}.${Buffer.from(
        JSON.stringify(idTokenClaims()),
      ).toString('base64url')}.`
      installOkta({ token: () => tokenResponse({ id_token: unsigned }) })

      const error = await failureOf(() => exchangeCode(finish))

      expect(error).toBeInstanceOf(OktaApiError)
      expect(error).toMatchObject({ code: 'invalid_id_token' })
      expect(requestsTo('/v1/keys')).toHaveLength(0)
      expect(requestsTo('/v1/userinfo')).toHaveLength(0)
    })

    it('rejects an access token that does not match at_hash', async () => {
      installOkta({ token: () => tokenResponse({ access_token: 'swapped-access-token' }) })

      await expect(exchangeCode(finish)).rejects.toMatchObject({ code: 'invalid_id_token' })
    })

    it('requires redirectUri before contacting Okta', async () => {
      installOkta()

      await expect(exchangeCode({ code: 'auth-code-123' })).rejects.toThrow(
        /Okta requires it on the code exchange/,
      )
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it.each([
      ['an empty code', { code: ' ' }, /needs the `code` query parameter/],
      ['a malformed verifier', { codeVerifier: 'short' }, /codeVerifier/],
      ['a blank nonce', { nonce: '' }, /blank `nonce`/],
    ])('throws a TypeError for %s', async (_label, overrides, message) => {
      installOkta()

      const error = await failureOf(() => exchangeCode({ ...finish, ...overrides }))

      expect(error).toBeInstanceOf(TypeError)
      expect((error as Error).message).toMatch(message)
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('throws a tagged 503 when OKTA_CLIENT_SECRET is missing', async () => {
      installOkta()
      delete process.env.OKTA_CLIENT_SECRET

      await expect(exchangeCode(finish)).rejects.toMatchObject({
        statusCode: 503,
        errorKey: 'config.notConfigured',
        message: expect.stringContaining('OKTA_CLIENT_SECRET is not set'),
      })
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('throws invalid_grant (expired, reused or PKCE mismatch) without reporting it', async () => {
      installOkta({
        token: () =>
          jsonResponse(400, {
            error: 'invalid_grant',
            error_description: 'The authorization code is invalid or has expired.',
          }),
      })

      const error = await failureOf(() => exchangeCode(finish))

      expect(error).toBeInstanceOf(OktaApiError)
      expect(error).toMatchObject({ status: 400, code: 'invalid_grant' })
      expect(trackBondFailure).not.toHaveBeenCalled()
    })

    it('reports invalid_client', async () => {
      installOkta({ token: () => jsonResponse(401, { error: 'invalid_client' }) })

      await expect(exchangeCode(finish)).rejects.toMatchObject({ code: 'invalid_client' })
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'sso-okta',
        operation: 'exchangeCode',
        error: { name: 'OktaHttp401' },
        detail: 'invalid_client',
      })
    })

    it('reports a token response without an ID token, with the access token redacted', async () => {
      installOkta({ token: () => tokenResponse({ id_token: undefined }) })

      const error = await failureOf(() => exchangeCode(finish))

      expect(error).toMatchObject({
        status: 200,
        code: 'invalid_response',
        body: expect.objectContaining({ access_token: '[redacted]' }),
      })
      expect((error as Error).message).toContain('openid scope')
      expect(JSON.stringify((error as OktaApiError).body)).not.toContain(ACCESS_TOKEN)
      expect(trackBondFailure).toHaveBeenCalledWith(
        expect.objectContaining({ error: { name: 'OktaInvalidResponse' } }),
      )
    })

    it('rejects a userinfo answer for another user', async () => {
      installOkta({ userinfo: () => jsonResponse(200, userInfoBody({ sub: '00uSOMEONEELSE' })) })

      const error = await failureOf(() => exchangeCode(finish))

      expect(error).toMatchObject({ status: 200, code: 'invalid_userinfo' })
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'sso-okta',
        operation: 'getUserInfo',
        error: { name: 'OktaUserInfoMismatch' },
        detail: 'invalid_userinfo',
      })
    })

    it('throws the userinfo endpoint error', async () => {
      installOkta({
        userinfo: () =>
          new Response('', {
            status: 401,
            headers: { 'WWW-Authenticate': 'Bearer error="invalid_token"' },
          }),
      })

      await expect(exchangeCode(finish)).rejects.toMatchObject({
        status: 401,
        code: 'invalid_token',
      })
    })

    it('throws on a userinfo body that is not an object', async () => {
      installOkta({ userinfo: () => jsonResponse(200, ['nope']) })

      await expect(exchangeCode(finish)).rejects.toMatchObject({ code: 'invalid_response' })
    })

    it('uses the ID token email when userinfo has none, and fails without any', async () => {
      installOkta({ userinfo: () => jsonResponse(200, { sub: USER_ID }) })
      const { profile } = await exchangeCode(finish)
      expect(profile.email).toBe('john.doe@example.com')

      installOkta({
        token: () => tokenResponse({ id_token: signJwt(idTokenClaims({ email: undefined })) }),
        userinfo: () => jsonResponse(200, { sub: USER_ID }),
      })
      const error = await failureOf(() => exchangeCode(finish))
      expect(error).toMatchObject({ code: 'missing_email' })
      expect((error as Error).message).toContain('`email` scope')
      expect(trackBondFailure).toHaveBeenCalledWith(
        expect.objectContaining({ error: { name: 'OktaMissingEmail' } }),
      )
    })

    it('fails when the ID token has no idp claim', async () => {
      installOkta({
        token: () => tokenResponse({ id_token: signJwt(idTokenClaims({ idp: undefined })) }),
      })

      await expect(exchangeCode(finish)).rejects.toMatchObject({ code: 'missing_idp' })
    })

    it('reports profile.organizationId from the signed idp, never from userinfo', async () => {
      installOkta({
        token: () => tokenResponse({ id_token: signJwt(idTokenClaims({ idp: '0oa1acmeidp' })) }),
        userinfo: () => jsonResponse(200, userInfoBody({ idp: '0oa1othertenant' })),
      })

      const { profile } = await exchangeCode(finish)

      expect(profile.organizationId).toBe('0oa1acmeidp')
      expect(profile.connectionId).toBe('0oa1acmeidp')
    })
  })

  describe('wiring', () => {
    it('implements the core SsoProvider without the connection reads', () => {
      expect(provider.getAuthorizationUrl).toBe(getAuthorizationUrl)
      expect(provider.exchangeCode).toBe(exchangeCode)
      expect(provider.listConnections).toBeUndefined()
      expect(provider.getConnection).toBeUndefined()
    })

    it('runs a full sign-in through the @molecule/api-sso core', async () => {
      installOkta({
        token: () => tokenResponse({ id_token: signJwt(idTokenClaims({ nonce: 'nonce-core' })) }),
      })
      sso.setProvider(provider)
      const { codeVerifier, codeChallenge } = createPkcePair()

      // The core forwards the whole params object, so Okta's extra fields arrive
      // too; typed variables (not object literals) pass the core's signatures.
      const startParams: OktaAuthorizationUrlParams = {
        ...start,
        codeChallenge,
        nonce: 'nonce-core',
      }
      const finishParams: OktaExchangeCodeParams = { ...finish, codeVerifier, nonce: 'nonce-core' }
      const url = new URL(sso.getAuthorizationUrl(startParams))
      const { profile } = await sso.exchangeCode(finishParams)

      expect(url.searchParams.get('code_challenge')).toBe(codeChallenge)
      expect(url.searchParams.get('nonce')).toBe('nonce-core')
      expect(profile.organizationId).toBe(ORG_ID)
      const tokenBody = new URLSearchParams(String(requestsTo('/v1/token')[0]?.init.body))
      expect(tokenBody.get('code_verifier')).toBe(codeVerifier)
    })

    it('surfaces the missing redirectUri through the core exchange', async () => {
      installOkta()
      sso.setProvider(provider)

      await expect(sso.exchangeCode({ code: 'auth-code-123' })).rejects.toThrow(TypeError)
    })

    it('exports the public API from the barrel', () => {
      expect(barrel.provider).toBe(provider)
      expect(barrel.verifyIdToken).toBe(verifyIdToken)
      expect(Object.keys(barrel).sort()).toEqual(
        [
          'OKTA_AUTH_SERVER_ID_PATTERN',
          'OKTA_CLOCK_SKEW_SECONDS',
          'OKTA_DEFAULT_AUTH_SERVER_ID',
          'OKTA_DEFAULT_SCOPES',
          'OKTA_DOMAIN_PATTERN',
          'OKTA_JWKS_CACHE_TTL_MS',
          'OKTA_JWKS_REFRESH_COOLDOWN_MS',
          'OKTA_TIMEOUT_MS',
          'OktaApiError',
          'accessTokenHash',
          'clearOktaJwksCache',
          'createCodeChallenge',
          'createNonce',
          'createPkcePair',
          'exchangeCode',
          'getAuthorizationUrl',
          'isCodeChallenge',
          'isCodeVerifier',
          'provider',
          'resolveOktaConfig',
          'ssoOktaSecretDefinitions',
          'toSsoProfile',
          'verifyIdToken',
        ].sort(),
      )
    })
  })
})
