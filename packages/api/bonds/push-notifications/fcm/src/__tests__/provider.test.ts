/**
 * Tests for the Firebase Cloud Messaging (FCM HTTP v1) native push provider.
 */

import { createVerify, generateKeyPairSync } from 'node:crypto'

import { beforeEach, describe, expect, it, vi } from 'vitest'

const mockTrackBondFailure = vi.fn()
vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: (...args: unknown[]) => mockTrackBondFailure(...args),
}))

import { buildFcmMessage, buildServiceAccountJwt, createProvider } from '../provider.js'
import { FcmPushError } from '../types.js'

const { privateKey, publicKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
})

const testCreds = {
  projectId: 'molecule-mobile-test',
  clientEmail: 'fcm-test@molecule-mobile-test.iam.gserviceaccount.com',
  privateKey,
}

const jsonResponse = (body: unknown, status = 200): Response =>
  new Response(typeof body === 'string' ? body : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })

describe('@molecule/api-push-notifications-fcm', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    delete process.env.FCM_SERVICE_ACCOUNT_JSON
    delete process.env.FCM_PROJECT_ID
    delete process.env.FCM_CLIENT_EMAIL
    delete process.env.FCM_PRIVATE_KEY
  })

  it('signs a valid RS256 service-account JWT verifiable with the RSA public key', () => {
    const jwt = buildServiceAccountJwt(
      {
        clientEmail: testCreds.clientEmail,
        privateKey: testCreds.privateKey,
        tokenUri: 'https://oauth2.googleapis.com/token',
      },
      1_700_000_000,
    )

    const [encodedHeader, encodedClaims, encodedSig] = jwt.split('.')
    expect(encodedHeader).toBeTruthy()
    expect(encodedClaims).toBeTruthy()
    expect(encodedSig).toBeTruthy()

    const header = JSON.parse(Buffer.from(encodedHeader, 'base64url').toString('utf8'))
    const claims = JSON.parse(Buffer.from(encodedClaims, 'base64url').toString('utf8'))
    expect(header).toEqual({ alg: 'RS256', typ: 'JWT' })
    expect(claims).toMatchObject({
      iss: testCreds.clientEmail,
      sub: testCreds.clientEmail,
      scope: 'https://www.googleapis.com/auth/firebase.messaging',
      aud: 'https://oauth2.googleapis.com/token',
      iat: 1_700_000_000,
      exp: 1_700_003_600,
    })

    const verifier = createVerify('RSA-SHA256')
    verifier.update(`${encodedHeader}.${encodedClaims}`)
    verifier.end()
    expect(verifier.verify(publicKey, Buffer.from(encodedSig, 'base64url'))).toBe(true)
  })

  it('maps NotificationPayload and SendOptions into an FCM HTTP v1 message envelope', () => {
    const envelope = buildFcmMessage(
      'device-token-1',
      {
        title: 'Invoice paid',
        options: {
          body: '$49.00 received',
          image: 'https://example.com/banner.png',
          icon: 'ic_notification',
          tag: 'billing',
          badge: '3',
          data: { invoiceId: 42, nested: { ok: true }, route: '/billing' },
        },
      },
      { ttl: 120, urgency: 'high', topic: 'billing-update' },
      1_700_000_000,
    )

    expect(envelope).toEqual({
      message: {
        token: 'device-token-1',
        notification: {
          title: 'Invoice paid',
          body: '$49.00 received',
          image: 'https://example.com/banner.png',
        },
        data: {
          invoiceId: '42',
          nested: '{"ok":true}',
          route: '/billing',
        },
        android: {
          priority: 'high',
          ttl: '120s',
          collapse_key: 'billing-update',
          notification: { tag: 'billing', icon: 'ic_notification' },
        },
        apns: {
          headers: {
            'apns-priority': '10',
            'apns-expiration': '1700000120',
            'apns-collapse-id': 'billing-update',
          },
          payload: {
            aps: { badge: 3 },
          },
        },
      },
    })
  })

  it('omits visual notification and sets content-available=1 plus APNs background headers for silent payloads', () => {
    const envelope = buildFcmMessage('tok', {
      title: 'Sync',
      options: { silent: true, data: { sync: true } },
    })

    expect(envelope.message.notification).toBeUndefined()
    expect(envelope.message.data).toEqual({ sync: 'true' })
    expect(envelope.message.apns).toEqual({
      headers: {
        'apns-push-type': 'background',
        'apns-priority': '5',
      },
      payload: { aps: { 'content-available': 1 } },
    })
  })

  it('exchanges an OAuth2 token once, caches it across concurrent sendMany calls, and posts to FCM v1', async () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>(async (input) => {
      const url = String(input)
      if (url === 'https://oauth2.googleapis.com/token') {
        return jsonResponse({ access_token: 'ya29.test-token', expires_in: 3600 })
      }
      return jsonResponse({ name: 'projects/molecule-mobile-test/messages/0:123' })
    })

    const fcm = createProvider({ ...testCreds, fetch: fetchMock })
    const results = await fcm.sendMany(['tok-a', 'tok-b'], {
      title: 'Hello',
      options: { body: 'World' },
    })

    expect(results).toHaveLength(2)
    expect(results[0].result?.statusCode).toBe(200)
    expect(results[1].result?.statusCode).toBe(200)

    const tokenCalls = fetchMock.mock.calls.filter(
      ([url]) => String(url) === 'https://oauth2.googleapis.com/token',
    )
    const sendCalls = fetchMock.mock.calls.filter(([url]) =>
      String(url).endsWith('/v1/projects/molecule-mobile-test/messages:send'),
    )
    expect(tokenCalls).toHaveLength(1)
    expect(sendCalls).toHaveLength(2)

    const headers = sendCalls[0][1]?.headers as Record<string, string>
    expect(headers.authorization).toBe('Bearer ya29.test-token')
  })

  it('loads credentials from FCM_SERVICE_ACCOUNT_JSON and unescapes \\n in FCM_PRIVATE_KEY', async () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>(async (input) => {
      if (String(input).includes('oauth2.googleapis.com')) {
        return jsonResponse({ access_token: 'ya29.env-token', expires_in: 3600 })
      }
      return jsonResponse({ name: 'projects/from-env/messages/1' })
    })

    process.env.FCM_SERVICE_ACCOUNT_JSON = JSON.stringify({
      project_id: 'from-env',
      client_email: testCreds.clientEmail,
      private_key: privateKey.replace(/\n/g, '\\n'),
    })

    const fcm = createProvider({ fetch: fetchMock })
    const result = await fcm.send('tok-env', { title: 'Env test' })
    expect(result.statusCode).toBe(200)
    expect(String(fetchMock.mock.calls[1][0])).toContain('/v1/projects/from-env/messages:send')
  })

  it('normalizes FCM UNREGISTERED errors to statusCode 410 and tracks bond failure', async () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>(async (input) => {
      if (String(input).includes('oauth2.googleapis.com')) {
        return jsonResponse({ access_token: 'ya29.tok', expires_in: 3600 })
      }
      return jsonResponse(
        {
          error: {
            code: 404,
            message: 'Requested entity was not found.',
            status: 'NOT_FOUND',
            details: [
              {
                '@type': 'type.googleapis.com/google.firebase.fcm.v1.FcmError',
                errorCode: 'UNREGISTERED',
              },
            ],
          },
        },
        404,
      )
    })

    const fcm = createProvider({ ...testCreds, fetch: fetchMock })
    await expect(fcm.send('dead-token', { title: 'Hi' })).rejects.toMatchObject({
      name: 'FcmPushError',
      statusCode: 410,
      fcmErrorCode: 'UNREGISTERED',
    })
    expect(mockTrackBondFailure).toHaveBeenCalledWith(
      expect.objectContaining({
        bond: 'push-notifications-fcm',
        operation: 'send',
        error: expect.any(FcmPushError),
      }),
    )
  })

  it('invalidates the cached OAuth2 access token when FCM responds with 401 Unauthorized', async () => {
    let tokenCount = 0
    let sendCount = 0
    const fetchMock = vi.fn<typeof globalThis.fetch>(async (input) => {
      if (String(input).includes('oauth2.googleapis.com')) {
        tokenCount += 1
        return jsonResponse({ access_token: `ya29.tok-${tokenCount}`, expires_in: 3600 })
      }
      sendCount += 1
      if (sendCount === 1) {
        return jsonResponse({ error: { code: 401, message: 'Invalid credentials' } }, 401)
      }
      return jsonResponse({ name: 'projects/molecule-mobile-test/messages/ok' })
    })

    const fcm = createProvider({ ...testCreds, fetch: fetchMock })
    await expect(fcm.send('tok-1', { title: 'First' })).rejects.toMatchObject({ statusCode: 401 })
    const second = await fcm.send('tok-1', { title: 'Second' })
    expect(second.statusCode).toBe(200)
    expect(tokenCount).toBe(2)
  })

  it('throws a clear configuration error when credentials are missing', async () => {
    const fcm = createProvider()
    await expect(fcm.send('tok', { title: 'Hi' })).rejects.toThrow(
      /FCM push notifications not configured/,
    )
  })
})
