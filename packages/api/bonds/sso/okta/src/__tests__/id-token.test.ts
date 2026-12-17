/**
 * Tests for Okta ID-token verification: the strict RS256 allow-list (alg
 * confusion, `none`, PSS), the signature, and every claim check.
 *
 * @module
 */

import { constants, createHmac, sign } from 'node:crypto'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

import { trackBondFailure } from '@molecule/api-analytics'

import { OktaApiError } from '../client.js'
import {
  accessTokenHash,
  OKTA_CLOCK_SKEW_SECONDS,
  type OktaIdTokenRejection,
  verifyIdToken,
} from '../id-token.js'
import { clearOktaJwksCache } from '../jwks.js'
import type { VerifyIdTokenOptions } from '../types.js'
import {
  ACCESS_TOKEN,
  atHashOf,
  CLIENT_ID,
  failureOf,
  idTokenClaims,
  installOkta,
  ISSUER,
  jwkOf,
  keysResponse,
  mockFetch,
  nowSeconds,
  ORG_ID,
  otherKey,
  requestsTo,
  segment,
  setOktaEnv,
  signingKey,
  signJwt,
  USER_ID,
} from './helpers.js'

/**
 * Verifies a token that must be rejected and checks the error and report.
 * @param token - The ID token.
 * @param reason - The expected rejection reason.
 * @param options - Verification options.
 * @returns The error.
 */
const expectRejected = async (
  token: string,
  reason: OktaIdTokenRejection,
  options: VerifyIdTokenOptions = {},
): Promise<OktaApiError> => {
  const error = await failureOf(() => verifyIdToken(token, options))

  expect(error).toBeInstanceOf(OktaApiError)
  const apiError = error as OktaApiError
  expect(apiError.code).toBe('invalid_id_token')
  expect(apiError.status).toBeUndefined()
  expect(apiError.message).toContain(`Okta ID token rejected (${reason})`)
  expect(apiError).not.toHaveProperty('statusCode')
  if (token.length > 20) expect(apiError.message).not.toContain(token.slice(-20))
  expect(trackBondFailure).toHaveBeenCalledWith({
    bond: 'sso-okta',
    operation: 'verifyIdToken',
    error: { name: 'OktaInvalidIdToken' },
    detail: reason,
  })
  return apiError
}

describe('@molecule/api-sso-okta verifyIdToken', () => {
  const originalEnv = process.env

  beforeEach(() => {
    vi.resetAllMocks()
    vi.stubGlobal('fetch', mockFetch)
    process.env = { ...originalEnv }
    setOktaEnv()
    clearOktaJwksCache()
    installOkta()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    process.env = originalEnv
  })

  it('returns the claims of a valid RS256 token', async () => {
    const claims = await verifyIdToken(signJwt(idTokenClaims()), { accessToken: ACCESS_TOKEN })

    expect(claims).toMatchObject({
      iss: ISSUER,
      sub: USER_ID,
      aud: CLIENT_ID,
      idp: ORG_ID,
      email: 'john.doe@example.com',
      amr: ['pwd'],
    })
    expect(requestsTo('/v1/keys')).toHaveLength(1)
    expect(trackBondFailure).not.toHaveBeenCalled()
  })

  describe('algorithm allow-list', () => {
    it("rejects alg 'none' (an unsigned token) before fetching any key", async () => {
      const token = `${segment({ alg: 'none', kid: 'kid-current' })}.${segment(idTokenClaims())}.`

      const error = await expectRejected(token, 'alg')

      expect(error.message).toContain('only RS256 is accepted')
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('rejects HS256 signed with the public key as the HMAC secret (alg confusion)', async () => {
      const header = segment({ alg: 'HS256', kid: 'kid-current', typ: 'JWT' })
      const payload = segment(idTokenClaims())
      const publicPem = signingKey.publicKey.export({ format: 'pem', type: 'spki' })
      const signature = createHmac('sha256', publicPem)
        .update(`${header}.${payload}`)
        .digest('base64url')

      await expectRejected(`${header}.${payload}.${signature}`, 'alg')

      expect(mockFetch).not.toHaveBeenCalled()
    })

    it.each(['RS384', 'RS512', 'PS256', 'ES256', 'rs256', 'RS256 ', ''])(
      'rejects alg %j',
      async (alg) => {
        await expectRejected(signJwt(idTokenClaims(), { header: { alg } }), 'alg')
      },
    )

    it('rejects a missing or non-string alg', async () => {
      await expectRejected(signJwt(idTokenClaims(), { header: { alg: undefined } }), 'alg')
      await expectRejected(signJwt(idTokenClaims(), { header: { alg: ['RS256'] } }), 'alg')
    })

    it('rejects an RSA-PSS signature presented as RS256', async () => {
      const header = segment({ alg: 'RS256', kid: 'kid-current' })
      const payload = segment(idTokenClaims())
      const signature = sign('sha256', Buffer.from(`${header}.${payload}`), {
        key: signingKey.privateKey,
        padding: constants.RSA_PKCS1_PSS_PADDING,
      }).toString('base64url')

      await expectRejected(`${header}.${payload}.${signature}`, 'signature')
    })

    it('rejects a crit header', async () => {
      await expectRejected(signJwt(idTokenClaims(), { header: { crit: ['exp'] } }), 'crit')
    })
  })

  describe('shape and signature', () => {
    it.each([
      ['two parts', 'a.b'],
      ['four parts', 'a.b.c.d'],
      ['an empty string', ''],
      ['a non-base64url header', `!!.${segment(idTokenClaims())}.sig`],
      ['a non-JSON header', `${Buffer.from('nope').toString('base64url')}.${segment({})}.sig`],
      ['an array payload', `${segment({ alg: 'RS256', kid: 'kid-current' })}.${segment([1])}.sig`],
    ])('rejects %s as malformed', async (_label, token) => {
      await expectRejected(token, 'malformed')
    })

    it('rejects a non-string token as malformed', async () => {
      // A JS caller (or a parsed body) can hand over anything.
      const notAString: string = JSON.parse('null')

      const error = await failureOf(() => verifyIdToken(notAString))

      expect(error).toMatchObject({ code: 'invalid_id_token' })
      expect((error as Error).message).toContain('(malformed)')
    })

    it('rejects a token without kid', async () => {
      await expectRejected(signJwt(idTokenClaims(), { header: { kid: undefined } }), 'kid')
    })

    it('rejects an RS256 token with an empty signature', async () => {
      const [header, payload] = signJwt(idTokenClaims()).split('.')
      await expectRejected(`${header}.${payload}.`, 'signature')
    })

    it('rejects a tampered payload', async () => {
      const [header, , signature] = signJwt(idTokenClaims()).split('.')
      const forged = segment(idTokenClaims({ sub: '00uattacker' }))

      await expectRejected(`${header}.${forged}.${signature}`, 'signature')
    })

    it('rejects a token signed by another key under a published kid', async () => {
      await expectRejected(signJwt(idTokenClaims(), { key: otherKey.privateKey }), 'signature')
    })

    it('rejects a kid a freshly fetched JWKS does not have, without fetching again', async () => {
      const error = await expectRejected(
        signJwt(idTokenClaims(), { header: { kid: 'kid-unknown' } }),
        'kid',
        { now: Date.now() },
      )

      expect(error.message).toContain('check OKTA_DOMAIN and OKTA_AUTH_SERVER_ID')
      expect(requestsTo('/v1/keys')).toHaveLength(1)
    })

    it('rejects a kid still unknown after the rotation refetch of an older JWKS', async () => {
      const t0 = Date.now()
      await verifyIdToken(signJwt(idTokenClaims()), { now: t0 })

      await expectRejected(signJwt(idTokenClaims(), { header: { kid: 'kid-unknown' } }), 'kid', {
        now: t0 + 60_000,
      })

      expect(requestsTo('/v1/keys')).toHaveLength(2)
    })

    it('accepts a token signed with a rotated-in key', async () => {
      const t0 = Date.now()
      await verifyIdToken(signJwt(idTokenClaims()), { now: t0 })
      installOkta({
        keys: () => keysResponse([jwkOf(), jwkOf(otherKey.publicKey, { kid: 'kid-next' })]),
      })

      const claims = await verifyIdToken(
        signJwt(idTokenClaims(), { header: { kid: 'kid-next' }, key: otherKey.privateKey }),
        { now: t0 + 60_000 },
      )

      expect(claims.sub).toBe(USER_ID)
      expect(requestsTo('/v1/keys')).toHaveLength(2)
    })
  })

  describe('claims', () => {
    it('rejects another issuer', async () => {
      const error = await expectRejected(
        signJwt(idTokenClaims({ iss: 'https://evil.okta.com/oauth2/default' })),
        'iss',
      )

      expect(error.message).toContain(`not ${ISSUER}`)
    })

    it('checks iss against OKTA_AUTH_SERVER_ID', async () => {
      process.env.OKTA_AUTH_SERVER_ID = 'aus1a2b3c4d5e6f7g8h9'

      await expectRejected(signJwt(idTokenClaims()), 'iss')
    })

    it('keeps the OKTA_DOMAIN issuer when OKTA_BASE_URL is set', async () => {
      process.env.OKTA_BASE_URL = 'https://login.example.com'

      const claims = await verifyIdToken(signJwt(idTokenClaims()))

      expect(claims.iss).toBe(ISSUER)
      expect(requestsTo('/v1/keys')[0]?.url.toString()).toBe(
        'https://login.example.com/oauth2/default/v1/keys',
      )
    })

    it.each([
      ['another client', '0oaOTHERCLIENT'],
      ['a missing aud', undefined],
      ['a numeric aud', 42],
      ['an array without the client', ['0oaOTHER']],
      ['an array with a non-string', [CLIENT_ID, 7]],
    ])('rejects %s as aud', async (_label, aud) => {
      await expectRejected(signJwt(idTokenClaims({ aud })), 'aud')
    })

    it('accepts an aud array with the client and a matching azp', async () => {
      const claims = await verifyIdToken(
        signJwt(idTokenClaims({ aud: [CLIENT_ID, 'api://default'], azp: CLIENT_ID })),
      )

      expect(claims.aud).toEqual([CLIENT_ID, 'api://default'])
    })

    it('rejects several audiences without azp, and an azp of another client', async () => {
      await expectRejected(signJwt(idTokenClaims({ aud: [CLIENT_ID, 'api://default'] })), 'azp')
      await expectRejected(signJwt(idTokenClaims({ azp: '0oaOTHER' })), 'azp')
    })

    it('rejects an expired token, and accepts one within the clock tolerance', async () => {
      const now = nowSeconds()

      await expectRejected(
        signJwt(idTokenClaims({ exp: now - OKTA_CLOCK_SKEW_SECONDS - 1 })),
        'exp',
        { now: now * 1000 },
      )
      const claims = await verifyIdToken(
        signJwt(idTokenClaims({ exp: now - OKTA_CLOCK_SKEW_SECONDS + 1 })),
        { now: now * 1000 },
      )
      expect(claims.exp).toBe(now - OKTA_CLOCK_SKEW_SECONDS + 1)
      expect(OKTA_CLOCK_SKEW_SECONDS).toBe(60)
    })

    it('rejects a missing or non-numeric exp and iat', async () => {
      await expectRejected(signJwt(idTokenClaims({ exp: undefined })), 'exp')
      await expectRejected(signJwt(idTokenClaims({ exp: '9999999999' })), 'exp')
      await expectRejected(signJwt(idTokenClaims({ iat: undefined })), 'iat')
    })

    it('rejects a token issued in the future', async () => {
      await expectRejected(
        signJwt(idTokenClaims({ iat: nowSeconds() + OKTA_CLOCK_SKEW_SECONDS + 30 })),
        'iat',
      )
    })

    it('rejects a token that is not valid yet (nbf), and accepts a past nbf', async () => {
      await expectRejected(
        signJwt(idTokenClaims({ nbf: nowSeconds() + OKTA_CLOCK_SKEW_SECONDS + 30 })),
        'nbf',
      )
      await expectRejected(signJwt(idTokenClaims({ nbf: 'soon' })), 'nbf')
      await expect(
        verifyIdToken(signJwt(idTokenClaims({ nbf: nowSeconds() - 10 }))),
      ).resolves.toMatchObject({ sub: USER_ID })
    })

    it('rejects a missing or blank sub', async () => {
      await expectRejected(signJwt(idTokenClaims({ sub: undefined })), 'sub')
      await expectRejected(signJwt(idTokenClaims({ sub: '  ' })), 'sub')
    })

    it('rejects a non-string idp', async () => {
      await expectRejected(signJwt(idTokenClaims({ idp: 12 })), 'malformed')
    })
  })

  describe('nonce', () => {
    it('accepts the nonce the sign-in was started with', async () => {
      const claims = await verifyIdToken(signJwt(idTokenClaims({ nonce: 'n-0S6_WzA2Mj' })), {
        nonce: 'n-0S6_WzA2Mj',
      })

      expect(claims.nonce).toBe('n-0S6_WzA2Mj')
    })

    it('rejects another nonce, and a token without one when one is expected', async () => {
      await expectRejected(signJwt(idTokenClaims({ nonce: 'n-attacker' })), 'nonce', {
        nonce: 'n-0S6_WzA2Mj',
      })
      await expectRejected(signJwt(idTokenClaims()), 'nonce', { nonce: 'n-0S6_WzA2Mj' })
      await expectRejected(signJwt(idTokenClaims({ nonce: 5 })), 'nonce', { nonce: '5' })
    })

    it('throws a TypeError when the token carries a nonce the caller did not pass', async () => {
      const error = await failureOf(() =>
        verifyIdToken(signJwt(idTokenClaims({ nonce: 'n-0S6_WzA2Mj' }))),
      )

      expect(error).toBeInstanceOf(TypeError)
      expect((error as Error).message).toContain('pass the nonce you stored to exchangeCode')
    })

    it('throws a TypeError for a blank nonce option before any request', async () => {
      await expect(verifyIdToken(signJwt(idTokenClaims()), { nonce: ' ' })).rejects.toThrow(
        TypeError,
      )
      expect(mockFetch).not.toHaveBeenCalled()
    })
  })

  describe('at_hash', () => {
    it('computes the OIDC at_hash (left half of SHA-256, base64url)', () => {
      expect(accessTokenHash(ACCESS_TOKEN)).toBe(atHashOf(ACCESS_TOKEN))
      expect(accessTokenHash(ACCESS_TOKEN)).toHaveLength(22)
    })

    it('rejects an access token that does not match at_hash', async () => {
      await expectRejected(signJwt(idTokenClaims()), 'at_hash', { accessToken: 'swapped-token' })
      await expectRejected(signJwt(idTokenClaims({ at_hash: 7 })), 'at_hash', {
        accessToken: ACCESS_TOKEN,
      })
    })

    it('skips the at_hash check when the token has none', async () => {
      await expect(
        verifyIdToken(signJwt(idTokenClaims({ at_hash: undefined })), { accessToken: 'any' }),
      ).resolves.toMatchObject({ sub: USER_ID })
    })
  })

  describe('configuration', () => {
    it('needs OKTA_CLIENT_ID and OKTA_DOMAIN before any request', async () => {
      delete process.env.OKTA_CLIENT_ID
      await expect(verifyIdToken(signJwt(idTokenClaims()))).rejects.toMatchObject({
        statusCode: 503,
      })

      setOktaEnv()
      delete process.env.OKTA_DOMAIN
      await expect(verifyIdToken(signJwt(idTokenClaims()))).rejects.toMatchObject({
        statusCode: 503,
      })
      expect(mockFetch).not.toHaveBeenCalled()
    })
  })
})
