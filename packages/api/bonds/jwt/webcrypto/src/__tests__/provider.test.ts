import { createHmac } from 'node:crypto'

import { jwtVerify, SignJWT } from 'jose'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { AsyncJwtProvider, JSONObject } from '@molecule/api-jwt'

import * as entry from '../index.js'
import { createProvider } from '../provider.js'

const SECRET = 'unit-test-secret-of-at-least-32-bytes'
const OTHER_SECRET = 'another-test-secret-of-at-least-32-bytes'
const NOW = 1_800_000_000
const WEEK = 60 * 60 * 24 * 7
const SECRET_ERROR = /at least 32 bytes/
const LIFETIME_ERROR = /positive integer in seconds/
const HEADER = { alg: 'HS256', typ: 'JWT' }

/**
 * Encodes a JSON value as one unpadded base64url token segment.
 * @param value - The header or claims to encode.
 * @returns The base64url segment.
 */
const encodeSegment = (value: unknown): string =>
  Buffer.from(JSON.stringify(value), 'utf8').toString('base64url')

/**
 * Decodes one base64url token segment into the JSON value it carries.
 * @param segment - The base64url segment.
 * @returns The decoded JSON value.
 */
const decodeSegment = (segment: string): unknown =>
  JSON.parse(Buffer.from(segment, 'base64url').toString('utf8'))

/**
 * Splits a compact token into its three segments.
 * @param token - The compact token.
 * @returns The header, payload and signature segments.
 */
const split = (token: string): { header: string; payload: string; signature: string } => {
  const [header = '', payload = '', signature = ''] = token.split('.')
  return { header, payload, signature }
}

/**
 * Signs a header and claims with `node:crypto` HMAC, bypassing the provider and jose.
 * @param header - The protected header.
 * @param claims - The claims set.
 * @param options - The signing secret and the HMAC digest.
 * @param options.secret - The signing secret.
 * @param options.digest - The HMAC digest algorithm.
 * @returns A compact token.
 */
const forge = (
  header: Record<string, unknown>,
  claims: Record<string, unknown>,
  options: { secret?: string; digest?: 'sha256' | 'sha384' | 'sha512' } = {},
): string => {
  const input = `${encodeSegment(header)}.${encodeSegment(claims)}`
  const signature = createHmac(options.digest ?? 'sha256', options.secret ?? SECRET)
    .update(input)
    .digest('base64url')
  return `${input}.${signature}`
}

/**
 * Moves the mocked wall clock.
 * @param seconds - Seconds since the Unix epoch.
 */
const setNow = (seconds: number): void => {
  vi.setSystemTime(seconds * 1000)
}

describe('@molecule/api-jwt-webcrypto', () => {
  let provider: AsyncJwtProvider

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] })
    setNow(NOW)
    provider = createProvider({ secret: SECRET })
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  describe('module surface', () => {
    it('exports createProvider from the package entry', () => {
      expect(entry.createProvider).toBe(createProvider)
    })

    it('implements exactly the AsyncJwtProvider methods', () => {
      const typed: AsyncJwtProvider = createProvider({ secret: SECRET })

      expect(typeof typed.signAsync).toBe('function')
      expect(typeof typed.verifyAsync).toBe('function')
      expect(typeof typed.decode).toBe('function')
      expect(Object.keys(typed).sort()).toEqual(['decode', 'signAsync', 'verifyAsync'])
    })

    it('signs and verifies asynchronously and decodes synchronously', async () => {
      const signing = provider.signAsync({ sub: 'user-1' })
      expect(signing).toBeInstanceOf(Promise)
      const token = await signing

      const verifying = provider.verifyAsync(token)
      expect(verifying).toBeInstanceOf(Promise)
      await verifying

      expect(provider.decode(token)).not.toBeInstanceOf(Promise)
    })
  })

  describe('configuration', () => {
    it.each([
      ['a missing secret', ''],
      ['a short secret', 'secret'],
      ['a 31-byte secret', 's'.repeat(31)],
      ['31 bytes of multi-byte characters', `${String.fromCodePoint(0xe9).repeat(15)}s`],
    ])('rejects %s', (_label, secret) => {
      expect(() => createProvider({ secret })).toThrow(SECRET_ERROR)
    })

    it('accepts a secret of exactly 32 bytes', async () => {
      const exact = createProvider({ secret: 's'.repeat(32) })

      const payload = await exact.verifyAsync(await exact.signAsync({ sub: 'user-1' }))

      expect(payload.sub).toBe('user-1')
    })

    it('measures the secret in UTF-8 bytes rather than characters', () => {
      const sixteenTwoByteCharacters = String.fromCodePoint(0xe9).repeat(16)
      const eightFourByteCharacters = String.fromCodePoint(0x1f600).repeat(8)

      expect(() => createProvider({ secret: sixteenTwoByteCharacters })).not.toThrow()
      expect(() => createProvider({ secret: eightFourByteCharacters })).not.toThrow()
    })

    it.each([
      0,
      -1,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      Number.MAX_SAFE_INTEGER + 1,
    ])('rejects the lifetime %s', (expiresInSeconds) => {
      expect(() => createProvider({ secret: SECRET, expiresInSeconds })).toThrow(LIFETIME_ERROR)
    })

    it('checks the secret before the lifetime', () => {
      expect(() => createProvider({ secret: '', expiresInSeconds: 0 })).toThrow(SECRET_ERROR)
    })

    it('defaults the lifetime to seven days', async () => {
      const payload = provider.decode(await provider.signAsync({ sub: 'user-1' }))

      expect(payload?.iat).toBe(NOW)
      expect(payload?.exp).toBe(NOW + WEEK)
    })

    it.each([1, 60, 3600, 31_536_000])(
      'uses the configured lifetime of %i seconds',
      async (seconds) => {
        const configured = createProvider({ secret: SECRET, expiresInSeconds: seconds })

        const payload = await configured.verifyAsync(await configured.signAsync({ sub: 'user-1' }))

        expect(payload.exp).toBe(NOW + seconds)
      },
    )
  })

  describe('signAsync', () => {
    it('returns a compact token of three base64url segments', async () => {
      const token = await provider.signAsync({ sub: 'user-1' })

      expect(token).toMatch(/^[\w-]+\.[\w-]+\.[\w-]+$/)
    })

    it('writes only the HS256 algorithm and JWT type into the header', async () => {
      const { header } = split(await provider.signAsync({ sub: 'user-1' }))

      expect(decodeSegment(header)).toEqual(HEADER)
    })

    it('stamps the issue time from the clock and the expiry from the lifetime', async () => {
      setNow(NOW + 12_345)
      const { payload } = split(await provider.signAsync({ sub: 'user-1' }))

      expect(decodeSegment(payload)).toEqual({
        sub: 'user-1',
        iat: NOW + 12_345,
        exp: NOW + 12_345 + WEEK,
      })
    })

    it('floors a clock between two seconds', async () => {
      vi.setSystemTime(NOW * 1000 + 999)

      const payload = provider.decode(await provider.signAsync({ sub: 'user-1' }))

      expect(payload?.iat).toBe(NOW)
    })

    it('keeps subject, issuer, audience and custom claims as given', async () => {
      const claims: JSONObject = {
        sub: 'user-123',
        iss: 'https://api.example.com',
        aud: ['web', 'mobile'],
        jti: 'session-9',
        role: 'admin',
        active: true,
        visits: 42,
        nothing: null,
        nested: { teams: ['a', 'b'], limits: { daily: 10 } },
        text: String.fromCodePoint(0x65e5, 0x672c, 0x1f600),
      }

      const payload = await provider.verifyAsync(await provider.signAsync(claims))

      expect(payload).toEqual({ ...claims, iat: NOW, exp: NOW + WEEK })
    })

    it('signs an empty payload', async () => {
      const payload = await provider.verifyAsync(await provider.signAsync({}))

      expect(payload).toEqual({ iat: NOW, exp: NOW + WEEK })
    })

    it('replaces issue and expiry times supplied in the payload', async () => {
      const token = await provider.signAsync({ sub: 'user-1', iat: 1, exp: 9_999_999_999 })

      expect(provider.decode(token)).toEqual({ sub: 'user-1', iat: NOW, exp: NOW + WEEK })
    })

    it('does not change the payload object it was given', async () => {
      const claims: JSONObject = { sub: 'user-1', nested: { list: [1, 2] } }

      await provider.signAsync(claims)

      expect(claims).toEqual({ sub: 'user-1', nested: { list: [1, 2] } })
    })

    it('signs with HMAC SHA-256 over the header and payload', async () => {
      const { header, payload, signature } = split(await provider.signAsync({ sub: 'user-1' }))

      const expected = createHmac('sha256', SECRET)
        .update(`${header}.${payload}`)
        .digest('base64url')

      expect(signature).toBe(expected)
    })

    it('produces tokens that jose verifies with the same secret', async () => {
      const token = await provider.signAsync({ sub: 'user-1' })

      const { payload, protectedHeader } = await jwtVerify(token, new TextEncoder().encode(SECRET))

      expect(protectedHeader).toEqual(HEADER)
      expect(payload).toEqual({ sub: 'user-1', iat: NOW, exp: NOW + WEEK })
    })

    it('signs different tokens for different payloads, secrets and times', async () => {
      const base = await provider.signAsync({ sub: 'user-1' })
      const otherPayload = await provider.signAsync({ sub: 'user-2' })
      const otherSecret = await createProvider({ secret: OTHER_SECRET }).signAsync({
        sub: 'user-1',
      })
      setNow(NOW + 1)
      const later = await provider.signAsync({ sub: 'user-1' })

      expect(new Set([base, otherPayload, otherSecret, later]).size).toBe(4)
      expect(split(otherSecret).payload).toBe(split(base).payload)
      expect(split(otherSecret).signature).not.toBe(split(base).signature)
    })
  })

  describe('verifyAsync', () => {
    it('returns the claims of a token it signed', async () => {
      const token = await provider.signAsync({ sub: 'user-1', role: 'member' })

      await expect(provider.verifyAsync(token)).resolves.toEqual({
        sub: 'user-1',
        role: 'member',
        iat: NOW,
        exp: NOW + WEEK,
      })
    })

    it('accepts a token signed by another instance holding the same secret', async () => {
      const issuer = createProvider({ secret: SECRET, expiresInSeconds: 120 })

      const payload = await provider.verifyAsync(await issuer.signAsync({ sub: 'user-1' }))

      expect(payload).toEqual({ sub: 'user-1', iat: NOW, exp: NOW + 120 })
    })

    it('accepts a correctly signed HS256 token from another library', async () => {
      const claims = { sub: 'user-1', iat: NOW - 10, exp: NOW + 10 }

      await expect(provider.verifyAsync(forge(HEADER, claims))).resolves.toEqual(claims)
    })

    it('rejects a token signed with a different secret', async () => {
      const token = await createProvider({ secret: OTHER_SECRET }).signAsync({ sub: 'user-1' })

      await expect(provider.verifyAsync(token)).rejects.toMatchObject({
        code: 'ERR_JWS_SIGNATURE_VERIFICATION_FAILED',
      })
    })

    it('rejects a secret that differs only by a trailing character', async () => {
      const token = await createProvider({ secret: `${SECRET}!` }).signAsync({ sub: 'user-1' })

      await expect(provider.verifyAsync(token)).rejects.toMatchObject({
        code: 'ERR_JWS_SIGNATURE_VERIFICATION_FAILED',
      })
    })

    it('rejects a payload changed after signing', async () => {
      const { header, signature } = split(
        await provider.signAsync({ sub: 'user-1', role: 'member' }),
      )
      const elevated = encodeSegment({ sub: 'user-1', role: 'admin', iat: NOW, exp: NOW + WEEK })

      await expect(
        provider.verifyAsync(`${header}.${elevated}.${signature}`),
      ).rejects.toMatchObject({
        code: 'ERR_JWS_SIGNATURE_VERIFICATION_FAILED',
      })
    })

    it('rejects an expiry extended after signing', async () => {
      const { header, signature } = split(await provider.signAsync({ sub: 'user-1' }))
      const extended = encodeSegment({ sub: 'user-1', iat: NOW, exp: NOW + WEEK * 52 })

      await expect(
        provider.verifyAsync(`${header}.${extended}.${signature}`),
      ).rejects.toMatchObject({
        code: 'ERR_JWS_SIGNATURE_VERIFICATION_FAILED',
      })
    })

    it('rejects a header changed after signing', async () => {
      const { payload, signature } = split(await provider.signAsync({ sub: 'user-1' }))
      const header = encodeSegment({ ...HEADER, kid: 'other-key' })

      await expect(provider.verifyAsync(`${header}.${payload}.${signature}`)).rejects.toMatchObject(
        {
          code: 'ERR_JWS_SIGNATURE_VERIFICATION_FAILED',
        },
      )
    })

    it('rejects a changed signature', async () => {
      const { header, payload, signature } = split(await provider.signAsync({ sub: 'user-1' }))
      const flipped = Buffer.from(signature, 'base64url')
      flipped[0] = (flipped[0] ?? 0) ^ 1

      await expect(
        provider.verifyAsync(`${header}.${payload}.${flipped.toString('base64url')}`),
      ).rejects.toMatchObject({ code: 'ERR_JWS_SIGNATURE_VERIFICATION_FAILED' })
    })

    it.each([
      ['an empty signature', ''],
      ['a truncated signature', 'AAAA'],
      ['the signature of another token', 'other'],
    ])('rejects %s', async (_label, kind) => {
      const { header, payload, signature } = split(await provider.signAsync({ sub: 'user-1' }))
      const other = split(await provider.signAsync({ sub: 'user-2' })).signature
      const replacement = kind === 'other' ? other : kind

      expect(replacement).not.toBe(signature)
      await expect(provider.verifyAsync(`${header}.${payload}.${replacement}`)).rejects.toThrow()
    })

    it('rejects an unsigned token that declares the "none" algorithm', async () => {
      const claims = { sub: 'admin', iat: NOW, exp: NOW + 60 }
      const unsigned = `${encodeSegment({ alg: 'none', typ: 'JWT' })}.${encodeSegment(claims)}.`

      await expect(provider.verifyAsync(unsigned)).rejects.toThrow()
      await expect(provider.verifyAsync(`${unsigned}AAAA`)).rejects.toThrow()
    })

    it.each([
      ['HS384', 'sha384'],
      ['HS512', 'sha512'],
    ] as const)('rejects a validly signed %s token', async (alg, digest) => {
      const token = forge(
        { alg, typ: 'JWT' },
        { sub: 'user-1', iat: NOW, exp: NOW + 60 },
        { digest },
      )

      await expect(provider.verifyAsync(token)).rejects.toMatchObject({
        code: 'ERR_JOSE_ALG_NOT_ALLOWED',
      })
    })

    it('rejects an HS512 token produced by jose with the same secret', async () => {
      const token = await new SignJWT({ sub: 'user-1' })
        .setProtectedHeader({ alg: 'HS512', typ: 'JWT' })
        .setIssuedAt(NOW)
        .setExpirationTime(NOW + 60)
        .sign(new TextEncoder().encode(SECRET))

      await expect(provider.verifyAsync(token)).rejects.toMatchObject({
        code: 'ERR_JOSE_ALG_NOT_ALLOWED',
      })
    })

    it.each([
      ['an asymmetric algorithm', { alg: 'RS256', typ: 'JWT' }],
      ['a missing algorithm', { typ: 'JWT' }],
    ])('rejects a header with %s', async (_label, header) => {
      const token = forge(header, { sub: 'user-1', iat: NOW, exp: NOW + 60 })

      await expect(provider.verifyAsync(token)).rejects.toThrow()
    })

    it.each([
      ['no type', { alg: 'HS256' }],
      ['an access-token type', { alg: 'HS256', typ: 'at+jwt' }],
      ['an unrelated type', { alg: 'HS256', typ: 'JWE' }],
    ])('rejects a correctly signed token with %s', async (_label, header) => {
      const token = forge(header, { sub: 'user-1', iat: NOW, exp: NOW + 60 })

      await expect(provider.verifyAsync(token)).rejects.toMatchObject({
        code: 'ERR_JWT_CLAIM_VALIDATION_FAILED',
        claim: 'typ',
      })
    })

    it.each([
      ['exp', { sub: 'user-1', iat: NOW }],
      ['iat', { sub: 'user-1', exp: NOW + 60 }],
    ])('rejects a correctly signed token without the %s claim', async (claim, claims) => {
      await expect(provider.verifyAsync(forge(HEADER, claims))).rejects.toMatchObject({
        code: 'ERR_JWT_CLAIM_VALIDATION_FAILED',
        claim,
        reason: 'missing',
      })
    })

    it.each([
      ['a text expiry', { sub: 'user-1', iat: NOW, exp: 'never' }],
      ['a text issue time', { sub: 'user-1', iat: 'now', exp: NOW + 60 }],
    ])('rejects a correctly signed token with %s', async (_label, claims) => {
      await expect(provider.verifyAsync(forge(HEADER, claims))).rejects.toMatchObject({
        code: 'ERR_JWT_CLAIM_VALIDATION_FAILED',
      })
    })

    it('accepts a token until the second before it expires', async () => {
      const shortLived = createProvider({ secret: SECRET, expiresInSeconds: 60 })
      const token = await shortLived.signAsync({ sub: 'user-1' })

      setNow(NOW + 59)

      await expect(shortLived.verifyAsync(token)).resolves.toMatchObject({ sub: 'user-1' })
    })

    it.each([
      ['at the expiry second', 60],
      ['one second after expiry', 61],
      ['a year after expiry', 31_536_000],
    ])('rejects a token %s', async (_label, elapsed) => {
      const shortLived = createProvider({ secret: SECRET, expiresInSeconds: 60 })
      const token = await shortLived.signAsync({ sub: 'user-1' })

      setNow(NOW + elapsed)

      await expect(shortLived.verifyAsync(token)).rejects.toMatchObject({
        code: 'ERR_JWT_EXPIRED',
        claim: 'exp',
      })
    })

    it('rejects an expired token no matter which lifetime the verifier is configured with', async () => {
      const issuer = createProvider({ secret: SECRET, expiresInSeconds: 60 })
      const token = await issuer.signAsync({ sub: 'user-1' })

      setNow(NOW + 3600)

      await expect(provider.verifyAsync(token)).rejects.toMatchObject({ code: 'ERR_JWT_EXPIRED' })
    })

    it('allows no clock tolerance for a token that expired one second ago', async () => {
      const token = forge(HEADER, { sub: 'user-1', iat: NOW - 60, exp: NOW - 1 })

      await expect(provider.verifyAsync(token)).rejects.toMatchObject({ code: 'ERR_JWT_EXPIRED' })
    })

    it('rejects a token that is not valid yet and accepts it once it is', async () => {
      const token = forge(HEADER, { sub: 'user-1', iat: NOW, nbf: NOW + 30, exp: NOW + 60 })

      await expect(provider.verifyAsync(token)).rejects.toMatchObject({
        code: 'ERR_JWT_CLAIM_VALIDATION_FAILED',
        claim: 'nbf',
      })

      setNow(NOW + 30)

      await expect(provider.verifyAsync(token)).resolves.toMatchObject({ sub: 'user-1' })
    })

    it.each([
      ['an empty string', ''],
      ['plain text', 'not a token'],
      ['one segment', 'abc'],
      ['two segments', 'abc.def'],
      ['four segments', 'a.b.c.d'],
      ['empty segments', '..'],
      ['segments that are not base64url JSON', '!!!.???.***'],
    ])('rejects %s', async (_label, malformed) => {
      await expect(provider.verifyAsync(malformed)).rejects.toThrow()
    })

    it('rejects a valid token with surrounding characters', async () => {
      const token = await provider.signAsync({ sub: 'user-1' })

      await expect(provider.verifyAsync(`Bearer ${token}`)).rejects.toThrow()
      await expect(provider.verifyAsync(`${token}.`)).rejects.toThrow()
      await expect(provider.verifyAsync(`${token}x`)).rejects.toThrow()
    })

    it('rejects a correctly signed payload that is not a JSON object', async () => {
      const input = `${encodeSegment(HEADER)}.${encodeSegment(['sub', 'admin'])}`
      const signature = createHmac('sha256', SECRET).update(input).digest('base64url')

      await expect(provider.verifyAsync(`${input}.${signature}`)).rejects.toThrow()
    })
  })

  describe('decode', () => {
    it('returns the claims of a valid token', async () => {
      const token = await provider.signAsync({ sub: 'user-1', role: 'member' })

      expect(provider.decode(token)).toEqual({
        sub: 'user-1',
        role: 'member',
        iat: NOW,
        exp: NOW + WEEK,
      })
    })

    it('reads claims without checking the signature, the secret or the expiry', async () => {
      const foreign = await createProvider({ secret: OTHER_SECRET, expiresInSeconds: 1 }).signAsync(
        {
          sub: 'user-1',
        },
      )
      const { header, payload } = split(foreign)

      setNow(NOW + 3600)

      expect(provider.decode(foreign)).toEqual({ sub: 'user-1', iat: NOW, exp: NOW + 1 })
      expect(provider.decode(`${header}.${payload}.forged`)).toEqual({
        sub: 'user-1',
        iat: NOW,
        exp: NOW + 1,
      })
      await expect(provider.verifyAsync(foreign)).rejects.toThrow()
    })

    it('reads an unsigned token that verification refuses', async () => {
      const claims = { sub: 'admin', iat: NOW, exp: NOW + 60 }
      const unsigned = `${encodeSegment({ alg: 'none' })}.${encodeSegment(claims)}.`

      expect(provider.decode(unsigned)).toEqual(claims)
      await expect(provider.verifyAsync(unsigned)).rejects.toThrow()
    })

    it.each([
      ['an empty string', ''],
      ['plain text', 'not a token'],
      ['one segment', 'abc'],
      ['a payload that is not base64url', 'abc.!!!.def'],
      ['a payload that is not JSON', `abc.${Buffer.from('nope').toString('base64url')}.def`],
      ['a payload that is a JSON array', `abc.${encodeSegment([1, 2])}.def`],
      ['a payload that is a JSON string', `abc.${encodeSegment('sub')}.def`],
      ['an encrypted (five-segment) token', 'a.b.c.d.e'],
    ])('returns null, without throwing, for %s', (_label, malformed) => {
      expect(provider.decode(malformed)).toBeNull()
    })
  })
})
