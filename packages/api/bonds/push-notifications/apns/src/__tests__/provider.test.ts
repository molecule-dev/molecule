/**
 * Tests for the Apple Push Notification service (APNs HTTP/2) native push provider.
 *
 * Every request goes through an injected `fetch`-shaped transport mock — no sockets, no network.
 */

import { createVerify, generateKeyPairSync, type KeyObject } from 'node:crypto'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mockTrackBondFailure = vi.fn()
vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: (...args: unknown[]) => mockTrackBondFailure(...args),
}))

import { getSecretDefinition } from '@molecule/api-secrets'

import {
  APNS_DEFAULT_BASE_URL,
  APNS_SANDBOX_BASE_URL,
  APNS_TOKEN_TTL_MS,
  buildApnsJwt,
  buildApnsRequest,
  createProvider,
  parseApnsPrivateKey,
  provider,
  pushNotificationsApnsSecretDefinitions,
  resolveApnsBaseUrl,
} from '../index.js'
import { type ApnsFetch, ApnsPushError, type ApnsRequestInit } from '../types.js'

const { privateKey, publicKey } = generateKeyPairSync('ec', {
  namedCurve: 'prime256v1',
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
})

const KEY_ID = 'ABC123DEFG'
const TEAM_ID = 'DEF123GHIJ'
const BUNDLE_ID = 'com.example.app'
const DEVICE_TOKEN = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90'
const NOW = new Date('2026-06-01T12:00:00.000Z')
const NOW_SEC = Math.floor(NOW.getTime() / 1000)

const ENV_KEYS = [
  'APNS_KEY_ID',
  'APNS_TEAM_ID',
  'APNS_PRIVATE_KEY',
  'APNS_BUNDLE_ID',
  'APNS_SANDBOX',
  'APNS_BASE_URL',
] as const

const testConfig = { keyId: KEY_ID, teamId: TEAM_ID, privateKey, bundleId: BUNDLE_ID }

/** Puts every required APNs secret into the environment. */
const stubRequiredEnv = (): void => {
  vi.stubEnv('APNS_KEY_ID', KEY_ID)
  vi.stubEnv('APNS_TEAM_ID', TEAM_ID)
  vi.stubEnv('APNS_PRIVATE_KEY', privateKey)
  vi.stubEnv('APNS_BUNDLE_ID', BUNDLE_ID)
}

const okResponse = (apnsId = 'eabeae54-14a8-11e5-b60b-1697f925ec7b'): Response =>
  new Response(null, { status: 200, headers: { 'apns-id': apnsId } })

const errorResponse = (status: number, body: unknown): Response =>
  new Response(typeof body === 'string' ? body : JSON.stringify(body), {
    status,
    headers: { 'apns-id': 'err-id', 'content-type': 'application/json' },
  })

/** Splits a compact JWS into its decoded parts. */
const decodeJwt = (
  jwt: string,
): {
  header: Record<string, unknown>
  claims: Record<string, unknown>
  signature: Buffer
  signingInput: string
} => {
  const [encodedHeader, encodedClaims, encodedSignature] = jwt.split('.')
  return {
    header: JSON.parse(Buffer.from(encodedHeader, 'base64url').toString('utf8')),
    claims: JSON.parse(Buffer.from(encodedClaims, 'base64url').toString('utf8')),
    signature: Buffer.from(encodedSignature, 'base64url'),
    signingInput: `${encodedHeader}.${encodedClaims}`,
  }
}

/** Verifies an ES256 JWT signature (IEEE-P1363 r||s) against the test public key. */
const verifyJwt = (jwt: string): boolean => {
  const { signature, signingInput } = decodeJwt(jwt)
  const verifier = createVerify('SHA256')
  verifier.update(signingInput)
  verifier.end()
  return verifier.verify({ key: publicKey, dsaEncoding: 'ieee-p1363' }, signature)
}

/** Returns the request init of the Nth transport call. */
const initOf = (mock: ReturnType<typeof vi.fn<ApnsFetch>>, index = 0): ApnsRequestInit =>
  mock.mock.calls[index][1]

/** Returns the bearer JWT sent with the Nth transport call. */
const jwtOf = (mock: ReturnType<typeof vi.fn<ApnsFetch>>, index = 0): string =>
  initOf(mock, index).headers.authorization.replace(/^bearer /, '')

describe('@molecule/api-push-notifications-apns', () => {
  let mockFetch: ReturnType<typeof vi.fn<ApnsFetch>>

  beforeEach(() => {
    vi.resetAllMocks()
    for (const key of ENV_KEYS) delete process.env[key]
    mockFetch = vi.fn<ApnsFetch>(async () => okResponse())
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  describe('buildApnsJwt', () => {
    it('signs an ES256 provider token (kid header, iss/iat claims) verifiable with the P-256 public key', () => {
      const jwt = buildApnsJwt({ keyId: KEY_ID, teamId: TEAM_ID, privateKey }, 1_700_000_000)
      const { header, claims, signature } = decodeJwt(jwt)

      expect(header).toEqual({ alg: 'ES256', kid: KEY_ID })
      expect(claims).toEqual({ iss: TEAM_ID, iat: 1_700_000_000 })
      expect(signature).toHaveLength(64)
      expect(verifyJwt(jwt)).toBe(true)
    })

    it('accepts an already-parsed KeyObject', () => {
      const key: KeyObject = parseApnsPrivateKey(privateKey)
      const jwt = buildApnsJwt({ keyId: KEY_ID, teamId: TEAM_ID, privateKey: key })
      expect(verifyJwt(jwt)).toBe(true)
      expect(decodeJwt(jwt).claims.iat).toBeTypeOf('number')
    })
  })

  describe('parseApnsPrivateKey', () => {
    const signsWith = (raw: string): boolean =>
      verifyJwt(buildApnsJwt({ keyId: KEY_ID, teamId: TEAM_ID, privateKey: raw }))

    it('reads PEM text with literal \\n escapes (single-line env var)', () => {
      expect(signsWith(privateKey.replace(/\n/g, '\\n'))).toBe(true)
    })

    it('reads the whole .p8 file base64-encoded', () => {
      expect(signsWith(Buffer.from(privateKey, 'utf8').toString('base64'))).toBe(true)
    })

    it('reads the bare base64 PKCS#8 body without PEM armor', () => {
      const body = privateKey.replace(/-----(BEGIN|END) PRIVATE KEY-----/g, '').replace(/\s+/g, '')
      expect(signsWith(body)).toBe(true)
    })

    it('rejects an RSA key with a P-256 hint', () => {
      const rsa = generateKeyPairSync('rsa', {
        modulusLength: 2048,
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
        publicKeyEncoding: { type: 'spki', format: 'pem' },
      })
      expect(() => parseApnsPrivateKey(rsa.privateKey)).toThrow(/P-256 EC key/)
    })

    it('rejects an unreadable value without echoing it', () => {
      const secret = 'not-a-key-super-secret-value'
      let thrown: unknown
      try {
        parseApnsPrivateKey(secret)
      } catch (error) {
        thrown = error
      }
      expect(thrown).toBeInstanceOf(Error)
      expect((thrown as Error).message).toMatch(/APNS_PRIVATE_KEY is not a readable APNs auth key/)
      expect((thrown as Error).message).not.toContain(secret)
    })
  })

  describe('buildApnsRequest', () => {
    it('maps a visible NotificationPayload and SendOptions onto APNs headers and the aps payload', () => {
      const request = buildApnsRequest(
        {
          title: 'Invoice paid',
          options: {
            body: '$49.00 received',
            badge: '3',
            tag: 'billing',
            image: 'https://example.com/banner.png',
            icon: 'ignored-on-ios',
            requireInteraction: true,
            data: { invoiceId: 42, nested: { ok: true }, skipped: undefined },
          },
        },
        BUNDLE_ID,
        { ttl: 120, urgency: 'high', topic: 'billing-update' },
        NOW_SEC,
      )

      expect(request).toEqual({
        headers: {
          'apns-topic': BUNDLE_ID,
          'apns-push-type': 'alert',
          'apns-priority': '10',
          'apns-expiration': String(NOW_SEC + 120),
          'apns-collapse-id': 'billing-update',
        },
        payload: {
          aps: {
            alert: { title: 'Invoice paid', body: '$49.00 received' },
            sound: 'default',
            badge: 3,
            'thread-id': 'billing',
            'mutable-content': 1,
          },
          image: 'https://example.com/banner.png',
          invoiceId: 42,
          nested: { ok: true },
        },
      })
    })

    it('sends a silent payload as a background push: content-available only, priority 5 even when urgency is high', () => {
      const request = buildApnsRequest(
        {
          title: 'Sync',
          options: { silent: true, badge: '9', body: 'hidden', data: { sync: true } },
        },
        BUNDLE_ID,
        { urgency: 'high' },
      )

      expect(request.headers).toEqual({
        'apns-topic': BUNDLE_ID,
        'apns-push-type': 'background',
        'apns-priority': '5',
      })
      expect(request.payload).toEqual({ aps: { 'content-available': 1 }, sync: true })
    })

    it('maps ttl 0 to apns-expiration 0 (deliver once, never store) and non-high urgency to priority 5', () => {
      const request = buildApnsRequest({ title: 'Code' }, BUNDLE_ID, { ttl: 0, urgency: 'normal' })
      expect(request.headers['apns-expiration']).toBe('0')
      expect(request.headers['apns-priority']).toBe('5')
    })

    it('omits optional headers and ignores a non-numeric badge, a non-finite ttl and a data.aps key', () => {
      const request = buildApnsRequest(
        {
          title: 'Hi',
          options: { badge: 'icon.png', data: { aps: { badge: 99 }, route: '/inbox' } },
        },
        BUNDLE_ID,
        { ttl: Number.POSITIVE_INFINITY },
      )
      expect(request.headers).toEqual({ 'apns-topic': BUNDLE_ID, 'apns-push-type': 'alert' })
      expect(request.payload).toEqual({
        aps: { alert: { title: 'Hi' }, sound: 'default' },
        route: '/inbox',
      })
    })
  })

  describe('resolveApnsBaseUrl', () => {
    it('defaults to production and honors APNS_SANDBOX, APNS_BASE_URL and explicit config in order', () => {
      expect(resolveApnsBaseUrl()).toBe(APNS_DEFAULT_BASE_URL)
      vi.stubEnv('APNS_SANDBOX', 'TRUE')
      expect(resolveApnsBaseUrl()).toBe(APNS_SANDBOX_BASE_URL)
      vi.stubEnv('APNS_BASE_URL', 'http://localhost:2197/')
      expect(resolveApnsBaseUrl()).toBe('http://localhost:2197')
      expect(resolveApnsBaseUrl({ sandbox: false })).toBe(APNS_DEFAULT_BASE_URL)
      expect(resolveApnsBaseUrl({ sandbox: true, baseUrl: 'https://proxy.example//' })).toBe(
        'https://proxy.example',
      )
    })

    it('treats APNS_SANDBOX values other than true/1/yes/on as production', () => {
      vi.stubEnv('APNS_SANDBOX', 'false')
      expect(resolveApnsBaseUrl()).toBe(APNS_DEFAULT_BASE_URL)
    })
  })

  describe('send', () => {
    it('POSTs to /3/device/<token> on the production endpoint with bearer JWT, apns-* headers and JSON body', async () => {
      vi.useFakeTimers({ toFake: ['Date'] })
      vi.setSystemTime(NOW)
      const apns = createProvider({ ...testConfig, fetch: mockFetch })

      const result = await apns.send(
        DEVICE_TOKEN,
        {
          title: 'New message',
          options: { body: 'You have 1 unread email', badge: '2', data: { conversationId: 'c-1' } },
        },
        { urgency: 'high', ttl: 60, topic: 'inbox' },
      )

      expect(mockFetch).toHaveBeenCalledTimes(1)
      const [url, init] = mockFetch.mock.calls[0]
      expect(url).toBe(`https://api.push.apple.com/3/device/${DEVICE_TOKEN}`)
      expect(init.method).toBe('POST')
      expect(init.headers).toEqual({
        authorization: expect.stringMatching(/^bearer [\w-]+\.[\w-]+\.[\w-]+$/),
        'content-type': 'application/json',
        'apns-topic': BUNDLE_ID,
        'apns-push-type': 'alert',
        'apns-priority': '10',
        'apns-expiration': String(NOW_SEC + 60),
        'apns-collapse-id': 'inbox',
      })
      expect(JSON.parse(init.body)).toEqual({
        aps: {
          alert: { title: 'New message', body: 'You have 1 unread email' },
          sound: 'default',
          badge: 2,
        },
        conversationId: 'c-1',
      })

      const jwt = jwtOf(mockFetch)
      expect(verifyJwt(jwt)).toBe(true)
      expect(decodeJwt(jwt).header).toEqual({ alg: 'ES256', kid: KEY_ID })
      expect(decodeJwt(jwt).claims).toEqual({ iss: TEAM_ID, iat: NOW_SEC })

      expect(result).toEqual({
        statusCode: 200,
        headers: { 'apns-id': 'eabeae54-14a8-11e5-b60b-1697f925ec7b' },
        body: '',
      })
      expect(mockTrackBondFailure).not.toHaveBeenCalled()
    })

    it('reads APNS_* env vars lazily at send time, not when the provider is created', async () => {
      const apns = createProvider({ fetch: mockFetch })
      stubRequiredEnv()

      await expect(apns.send(DEVICE_TOKEN, { title: 'Env' })).resolves.toMatchObject({
        statusCode: 200,
      })
      expect(initOf(mockFetch).headers['apns-topic']).toBe(BUNDLE_ID)
      expect(decodeJwt(jwtOf(mockFetch)).claims.iss).toBe(TEAM_ID)
    })

    it('uses the sandbox endpoint when APNS_SANDBOX=true', async () => {
      stubRequiredEnv()
      vi.stubEnv('APNS_SANDBOX', 'true')
      await createProvider({ fetch: mockFetch }).send(DEVICE_TOKEN, { title: 'Dev build' })
      expect(mockFetch.mock.calls[0][0]).toBe(
        `https://api.sandbox.push.apple.com/3/device/${DEVICE_TOKEN}`,
      )
    })

    it('honors an APNS_BASE_URL override (trailing slash trimmed) over APNS_SANDBOX', async () => {
      stubRequiredEnv()
      vi.stubEnv('APNS_SANDBOX', 'true')
      vi.stubEnv('APNS_BASE_URL', 'https://apns-mock.internal:8443/')
      await createProvider({ fetch: mockFetch }).send(DEVICE_TOKEN, { title: 'Mock' })
      expect(mockFetch.mock.calls[0][0]).toBe(
        `https://apns-mock.internal:8443/3/device/${DEVICE_TOKEN}`,
      )
    })

    it('prefers explicit config over env vars', async () => {
      stubRequiredEnv()
      const apns = createProvider({
        fetch: mockFetch,
        bundleId: 'com.example.other',
        sandbox: true,
      })
      await apns.send(DEVICE_TOKEN, { title: 'Config' })
      expect(mockFetch.mock.calls[0][0]).toBe(`${APNS_SANDBOX_BASE_URL}/3/device/${DEVICE_TOKEN}`)
      expect(initOf(mockFetch).headers['apns-topic']).toBe('com.example.other')
    })

    it('percent-encodes the device token into the request path', async () => {
      await createProvider({ ...testConfig, fetch: mockFetch }).send('../../x?y', { title: 'X' })
      expect(mockFetch.mock.calls[0][0]).toBe(`${APNS_DEFAULT_BASE_URL}/3/device/..%2F..%2Fx%3Fy`)
    })

    it.each(['APNS_KEY_ID', 'APNS_TEAM_ID', 'APNS_PRIVATE_KEY', 'APNS_BUNDLE_ID'])(
      'throws configNotConfiguredError for a missing %s without calling APNs',
      async (missingKey) => {
        stubRequiredEnv()
        delete process.env[missingKey]
        const apns = createProvider({ fetch: mockFetch })

        let thrown: unknown
        try {
          await apns.send(DEVICE_TOKEN, { title: 'Hi' })
        } catch (error) {
          thrown = error
        }
        expect(thrown).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
        expect((thrown as Error).message).toContain(`${missingKey} is not set`)
        expect((thrown as Error).message).toContain('APNs push notifications is disabled')
        expect(mockFetch).not.toHaveBeenCalled()
        expect(mockTrackBondFailure).not.toHaveBeenCalled()
      },
    )

    it('treats a blank secret as missing', async () => {
      stubRequiredEnv()
      vi.stubEnv('APNS_BUNDLE_ID', '   ')
      await expect(
        createProvider({ fetch: mockFetch }).send(DEVICE_TOKEN, { title: 'Hi' }),
      ).rejects.toMatchObject({ errorKey: 'config.notConfigured' })
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('fails clearly on an unreadable APNS_PRIVATE_KEY before calling APNs', async () => {
      const apns = createProvider({ ...testConfig, privateKey: 'garbage', fetch: mockFetch })
      await expect(apns.send(DEVICE_TOKEN, { title: 'Hi' })).rejects.toThrow(
        /APNS_PRIVATE_KEY is not a readable APNs auth key/,
      )
      expect(mockFetch).not.toHaveBeenCalled()
    })
  })

  describe('provider token cache', () => {
    it('reuses one JWT for 50 minutes, then signs a fresh one', async () => {
      vi.useFakeTimers({ toFake: ['Date'] })
      vi.setSystemTime(NOW)
      const apns = createProvider({ ...testConfig, fetch: mockFetch })

      await apns.send(DEVICE_TOKEN, { title: '1' })
      vi.setSystemTime(NOW.getTime() + APNS_TOKEN_TTL_MS - 1000)
      await apns.send(DEVICE_TOKEN, { title: '2' })
      vi.setSystemTime(NOW.getTime() + APNS_TOKEN_TTL_MS)
      await apns.send(DEVICE_TOKEN, { title: '3' })

      expect(APNS_TOKEN_TTL_MS).toBe(50 * 60 * 1000)
      expect(jwtOf(mockFetch, 1)).toBe(jwtOf(mockFetch, 0))
      expect(jwtOf(mockFetch, 2)).not.toBe(jwtOf(mockFetch, 0))
      expect(decodeJwt(jwtOf(mockFetch, 2)).claims.iat).toBe(NOW_SEC + APNS_TOKEN_TTL_MS / 1000)
    })

    it('signs a new JWT when the key ID is rotated in the environment', async () => {
      stubRequiredEnv()
      const apns = createProvider({ fetch: mockFetch })
      await apns.send(DEVICE_TOKEN, { title: '1' })
      vi.stubEnv('APNS_KEY_ID', 'ZZZ999YYYY')
      await apns.send(DEVICE_TOKEN, { title: '2' })
      expect(decodeJwt(jwtOf(mockFetch, 0)).header.kid).toBe(KEY_ID)
      expect(decodeJwt(jwtOf(mockFetch, 1)).header.kid).toBe('ZZZ999YYYY')
    })

    it('drops the cached JWT on 403 ExpiredProviderToken so the next send re-signs', async () => {
      vi.useFakeTimers({ toFake: ['Date'] })
      vi.setSystemTime(NOW)
      mockFetch
        .mockResolvedValueOnce(errorResponse(403, { reason: 'ExpiredProviderToken' }))
        .mockResolvedValueOnce(okResponse())
      const apns = createProvider({ ...testConfig, fetch: mockFetch })

      const error = await apns.send(DEVICE_TOKEN, { title: '1' }).catch((e: unknown) => e)
      expect(error).toBeInstanceOf(ApnsPushError)
      expect(error).toMatchObject({ status: 403, code: 'ExpiredProviderToken' })
      expect(error).not.toHaveProperty('statusCode')

      vi.setSystemTime(NOW.getTime() + 1000)
      await apns.send(DEVICE_TOKEN, { title: '2' })
      expect(decodeJwt(jwtOf(mockFetch, 1)).claims.iat).toBe(NOW_SEC + 1)
    })

    it('keeps the cached JWT on other 403 reasons (re-signing would only trip Apple rate limits)', async () => {
      mockFetch
        .mockResolvedValueOnce(errorResponse(403, { reason: 'InvalidProviderToken' }))
        .mockResolvedValueOnce(okResponse())
      const apns = createProvider({ ...testConfig, fetch: mockFetch })
      await expect(apns.send(DEVICE_TOKEN, { title: '1' })).rejects.toBeInstanceOf(ApnsPushError)
      await apns.send(DEVICE_TOKEN, { title: '2' })
      expect(jwtOf(mockFetch, 1)).toBe(jwtOf(mockFetch, 0))
    })

    it('clearTokenCache() forces a fresh JWT', async () => {
      vi.useFakeTimers({ toFake: ['Date'] })
      vi.setSystemTime(NOW)
      const apns = createProvider({ ...testConfig, fetch: mockFetch })
      await apns.send(DEVICE_TOKEN, { title: '1' })
      vi.setSystemTime(NOW.getTime() + 2000)
      apns.clearTokenCache()
      await apns.send(DEVICE_TOKEN, { title: '2' })
      expect(decodeJwt(jwtOf(mockFetch, 1)).claims.iat).toBe(NOW_SEC + 2)
    })
  })

  describe('errors and telemetry', () => {
    it('normalizes 410 Unregistered to statusCode 410 and tracks the bond failure', async () => {
      mockFetch.mockResolvedValueOnce(
        errorResponse(410, { reason: 'Unregistered', timestamp: 1_717_000_000_000 }),
      )
      const apns = createProvider({ ...testConfig, fetch: mockFetch })

      const error = await apns.send(DEVICE_TOKEN, { title: 'Hi' }).catch((e: unknown) => e)
      expect(error).toBeInstanceOf(ApnsPushError)
      expect(error).toMatchObject({
        name: 'ApnsPushError',
        statusCode: 410,
        status: 410,
        code: 'Unregistered',
        timestamp: 1_717_000_000_000,
        body: JSON.stringify({ reason: 'Unregistered', timestamp: 1_717_000_000_000 }),
        message: 'APNs send failed (410 Unregistered)',
      })
      expect(error).not.toHaveProperty('errorKey')
      expect(mockTrackBondFailure).toHaveBeenCalledExactlyOnceWith({
        bond: 'push-notifications-apns',
        operation: 'send',
        error,
        detail: 'HTTP 410 Unregistered',
      })
    })

    it.each(['BadDeviceToken', 'DeviceTokenNotForTopic', 'Unregistered'])(
      'normalizes 400 %s to statusCode 410 for dead-token pruning',
      async (reason) => {
        mockFetch.mockResolvedValueOnce(errorResponse(400, { reason }))
        const apns = createProvider({ ...testConfig, fetch: mockFetch })
        await expect(apns.send(DEVICE_TOKEN, { title: 'Hi' })).rejects.toMatchObject({
          statusCode: 410,
          status: 400,
          code: reason,
        })
        expect(mockTrackBondFailure).toHaveBeenCalledWith(
          expect.objectContaining({ detail: `HTTP 400 ${reason}` }),
        )
      },
    )

    it.each([
      [400, 'BadCollapseId'],
      [400, 'TopicDisallowed'],
      [403, 'InvalidProviderToken'],
      [413, 'PayloadTooLarge'],
      [429, 'TooManyRequests'],
      [500, 'InternalServerError'],
      [503, 'ServiceUnavailable'],
    ])(
      'throws an untagged ApnsPushError for %i %s (no statusCode/errorKey) and tracks it',
      async (status, reason) => {
        mockFetch.mockResolvedValueOnce(errorResponse(status, { reason }))
        const apns = createProvider({ ...testConfig, fetch: mockFetch })

        const error = await apns.send(DEVICE_TOKEN, { title: 'Hi' }).catch((e: unknown) => e)
        expect(error).toBeInstanceOf(ApnsPushError)
        expect(error).toMatchObject({ status, code: reason, body: JSON.stringify({ reason }) })
        expect(error).not.toHaveProperty('statusCode')
        expect(error).not.toHaveProperty('errorKey')
        expect(mockTrackBondFailure).toHaveBeenCalledExactlyOnceWith({
          bond: 'push-notifications-apns',
          operation: 'send',
          error,
          detail: `HTTP ${status} ${reason}`,
        })
      },
    )

    it('falls back to the HTTP status for a non-JSON error body', async () => {
      mockFetch.mockResolvedValueOnce(errorResponse(502, '<html>Bad Gateway</html>'))
      const apns = createProvider({ ...testConfig, fetch: mockFetch })

      const error = await apns.send(DEVICE_TOKEN, { title: 'Hi' }).catch((e: unknown) => e)
      expect(error).toMatchObject({
        status: 502,
        code: undefined,
        body: '<html>Bad Gateway</html>',
        message: 'APNs send failed with status 502: <html>Bad Gateway</html>',
      })
      expect(error).not.toHaveProperty('statusCode')
      expect(mockTrackBondFailure).toHaveBeenCalledWith(
        expect.objectContaining({ detail: 'HTTP 502' }),
      )
    })

    it('tracks and rethrows a network failure unchanged', async () => {
      const networkError = Object.assign(new Error('connect ECONNREFUSED 17.188.0.1:443'), {
        code: 'ECONNREFUSED',
      })
      mockFetch.mockRejectedValueOnce(networkError)
      const apns = createProvider({ ...testConfig, fetch: mockFetch })

      await expect(apns.send(DEVICE_TOKEN, { title: 'Hi' })).rejects.toBe(networkError)
      expect(mockTrackBondFailure).toHaveBeenCalledExactlyOnceWith({
        bond: 'push-notifications-apns',
        operation: 'send',
        error: networkError,
        detail: undefined,
      })
    })
  })

  describe('sendMany', () => {
    it('returns one entry per token in order, isolating failures and signing one JWT', async () => {
      mockFetch.mockImplementation(async (url) => {
        if (url.endsWith('/dead')) return errorResponse(410, { reason: 'Unregistered' })
        if (url.endsWith('/flaky')) throw new Error('stream reset')
        if (url.endsWith('/odd')) return Promise.reject('plain string rejection')
        return okResponse(`id-${url.split('/').pop()}`)
      })
      const apns = createProvider({ ...testConfig, fetch: mockFetch })

      const results = await apns.sendMany(['tok-a', 'dead', 'flaky', 'odd', 'tok-b'], {
        title: 'Hello',
        options: { body: 'World' },
      })

      expect(results.map((r) => r.token)).toEqual(['tok-a', 'dead', 'flaky', 'odd', 'tok-b'])
      expect(results[0]).toMatchObject({
        result: { statusCode: 200, headers: { 'apns-id': 'id-tok-a' } },
      })
      expect(results[0].error).toBeUndefined()
      expect(results[1].result).toBeUndefined()
      expect(results[1].error).toMatchObject({ statusCode: 410, code: 'Unregistered' })
      expect(results[2].error?.message).toBe('stream reset')
      expect(results[3].error).toBeInstanceOf(Error)
      expect(results[3].error?.message).toBe('plain string rejection')
      expect(results[4].result?.statusCode).toBe(200)

      const jwts = new Set(mockFetch.mock.calls.map(([, init]) => init.headers.authorization))
      expect(jwts.size).toBe(1)
    })

    it('returns an empty array for no tokens without calling APNs', async () => {
      const apns = createProvider({ ...testConfig, fetch: mockFetch })
      await expect(apns.sendMany([], { title: 'Nobody' })).resolves.toEqual([])
      expect(mockFetch).not.toHaveBeenCalled()
    })
  })

  describe('exports', () => {
    it('exposes a lazy NativePushProvider singleton for the apn platform', async () => {
      expect(provider.platform).toBe('apn')
      expect(typeof provider.send).toBe('function')
      expect(typeof provider.sendMany).toBe('function')
      expect(typeof provider.configure).toBe('function')
      expect(typeof provider.clearTokenCache).toBe('function')
      expect(typeof provider.close).toBe('function')

      provider.configure({ ...testConfig, fetch: mockFetch })
      await expect(provider.send(DEVICE_TOKEN, { title: 'Singleton' })).resolves.toMatchObject({
        statusCode: 200,
      })
      expect(verifyJwt(jwtOf(mockFetch))).toBe(true)
      provider.configure()
    })

    it('exports the Apple endpoints as constants', () => {
      expect(APNS_DEFAULT_BASE_URL).toBe('https://api.push.apple.com')
      expect(APNS_SANDBOX_BASE_URL).toBe('https://api.sandbox.push.apple.com')
    })

    it('registers every APNS_* secret definition with the secrets registry', () => {
      expect(pushNotificationsApnsSecretDefinitions.map((d) => [d.key, d.required])).toEqual([
        ['APNS_KEY_ID', true],
        ['APNS_TEAM_ID', true],
        ['APNS_PRIVATE_KEY', true],
        ['APNS_BUNDLE_ID', true],
        ['APNS_SANDBOX', false],
        ['APNS_BASE_URL', false],
      ])
      for (const definition of pushNotificationsApnsSecretDefinitions) {
        expect(getSecretDefinition(definition.key)).toEqual(definition)
        expect(definition.description).toMatch(/^[^—]+ — .+/)
        expect(definition.helpUrl).toMatch(/^https:\/\/developer\.apple\.com\//)
        expect(definition.example).toBeTruthy()
      }
    })
  })
})
