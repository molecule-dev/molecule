/**
 * Tests for Plivo webhook signature verification (V3 and V2).
 *
 * Every `sig` below was ACCEPTED by Plivo's own Node SDK (plivo 4.79.0,
 * `validateV3Signature` / `validateSignature`) for the same token, nonce,
 * method, URL and params — so these vectors pin this bond to Plivo's real
 * algorithm, not to a re-reading of it.
 *
 * @module
 */

import { createHmac } from 'node:crypto'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import {
  PLIVO_SIGNATURE_MA_V2_HEADER,
  PLIVO_SIGNATURE_MA_V3_HEADER,
  PLIVO_SIGNATURE_V2_HEADER,
  PLIVO_SIGNATURE_V2_NONCE_HEADER,
  PLIVO_SIGNATURE_V3_HEADER,
  PLIVO_SIGNATURE_V3_NONCE_HEADER,
  verifyWebhookSignatureV2,
  verifyWebhookSignatureV3,
} from '../index.js'

const TOKEN = 'test-auth-token'
const NONCE = '12345678901234567890'
const STATUS_URL = 'https://example.com/plivo/status'
const CALLBACK = {
  To: '+14155550123',
  From: '+14155550100',
  Status: 'delivered',
  MessageUUID: 'db3ce55a-7f1d-11e1-8ea7-1231380bc196',
}

/** Vectors accepted by Plivo's Node SDK `validateV3Signature`. */
const SDK_V3_VECTORS: {
  name: string
  method: 'GET' | 'POST'
  url: string
  params: Record<string, string | string[]>
  sig: string
}[] = [
  {
    name: 'GET without a query string',
    method: 'GET',
    url: STATUS_URL,
    params: {},
    sig: '4rVYxAWUHxjBPC9PWDdXJANHJpdaSwCl5gnhTAN1utI=',
  },
  {
    name: 'GET with an unsorted, repeated query string',
    method: 'GET',
    url: `${STATUS_URL}?b=2&a=1&a=0`,
    params: {},
    sig: 'X0CSU7WMDp7xR8IBPEh+FkzP4Pih12IB3+jyhUztVpU=',
  },
  {
    name: 'GET merging the URL query with extra params',
    method: 'GET',
    url: `${STATUS_URL}?z=9`,
    params: { c: '3', a: ['2', '1'] },
    sig: 'F/L5vuQtoac0WdxRFhmhnoDkhAsNxIuTlyw4ilEJQTk=',
  },
  {
    name: 'POST with an empty body',
    method: 'POST',
    url: STATUS_URL,
    params: {},
    sig: '4rVYxAWUHxjBPC9PWDdXJANHJpdaSwCl5gnhTAN1utI=',
  },
  {
    name: 'POST status callback body',
    method: 'POST',
    url: STATUS_URL,
    params: CALLBACK,
    sig: 'OY0ay3LESrEu/wjTrYyHh/mgln2Fm+CEWbvR/TNbywQ=',
  },
  {
    name: 'POST with a port, an encoded query value and a body',
    method: 'POST',
    url: 'https://example.com:8443/plivo/status?tenant=acme&b=x%20y',
    params: { Status: 'delivered', Units: '1' },
    sig: '6YvIOlMLidCTiuMF/XdCoWqc4Ycbmyxy156I4AiIHok=',
  },
  {
    name: 'POST with a query string and an empty body',
    method: 'POST',
    url: `${STATUS_URL}?tenant=acme`,
    params: {},
    sig: 'DKz6qSg1v7dbi1DPQ9bX8Me2Di8b3wrlZsgEBqHk3JE=',
  },
]

/** Accepted by Plivo's Node SDK `validateSignature` (V2) for `${STATUS_URL}?ignored=1`. */
const SDK_V2_SIG = '2h/ePZpNMJIZgiU3EpdPvsxMj4qGwPPUMoPkyHyPQjs='

describe('Plivo webhook signatures', () => {
  const originalEnv = process.env

  beforeEach(() => {
    process.env = { ...originalEnv }
    delete process.env.PLIVO_AUTH_TOKEN
  })

  afterEach(() => {
    process.env = originalEnv
  })

  it('exports the lowercase header names', () => {
    expect([
      PLIVO_SIGNATURE_V3_HEADER,
      PLIVO_SIGNATURE_MA_V3_HEADER,
      PLIVO_SIGNATURE_V3_NONCE_HEADER,
      PLIVO_SIGNATURE_V2_HEADER,
      PLIVO_SIGNATURE_MA_V2_HEADER,
      PLIVO_SIGNATURE_V2_NONCE_HEADER,
    ]).toEqual([
      'x-plivo-signature-v3',
      'x-plivo-signature-ma-v3',
      'x-plivo-signature-v3-nonce',
      'x-plivo-signature-v2',
      'x-plivo-signature-ma-v2',
      'x-plivo-signature-v2-nonce',
    ])
  })

  describe('verifyWebhookSignatureV3', () => {
    it.each(SDK_V3_VECTORS)(
      'accepts the SDK-verified vector: $name',
      ({ method, url, params, sig }) => {
        expect(verifyWebhookSignatureV3(method, url, params, NONCE, sig, TOKEN)).toBe(true)
      },
    )

    it('matches the documented signed string for a POST callback', () => {
      const signed =
        `${STATUS_URL}?From+14155550100MessageUUIDdb3ce55a-7f1d-11e1-8ea7-1231380bc196` +
        `StatusdeliveredTo+14155550123.${NONCE}`
      const sig = createHmac('sha256', TOKEN).update(signed).digest('base64')

      expect(verifyWebhookSignatureV3('POST', STATUS_URL, CALLBACK, NONCE, sig, TOKEN)).toBe(true)
    })

    it('accepts URLSearchParams built from the raw form body', () => {
      const body = new URLSearchParams(CALLBACK)
      const vector = SDK_V3_VECTORS[4]
      if (!vector) throw new Error('missing vector')

      expect(verifyWebhookSignatureV3('POST', STATUS_URL, body, NONCE, vector.sig, TOKEN)).toBe(
        true,
      )
    })

    it('accepts a lowercase method and skips undefined params', () => {
      const vector = SDK_V3_VECTORS[4]
      if (!vector) throw new Error('missing vector')

      expect(
        verifyWebhookSignatureV3(
          'post',
          STATUS_URL,
          { ...CALLBACK, Extra: undefined },
          NONCE,
          vector.sig,
          TOKEN,
        ),
      ).toBe(true)
    })

    it('accepts any one of several comma-separated signatures', () => {
      const vector = SDK_V3_VECTORS[4]
      if (!vector) throw new Error('missing vector')
      const header = `bm90LWEtcmVhbC1zaWduYXR1cmU=, ${vector.sig}`

      expect(verifyWebhookSignatureV3('POST', STATUS_URL, CALLBACK, NONCE, header, TOKEN)).toBe(
        true,
      )
    })

    it('accepts header values given as single-element arrays (Node IncomingHttpHeaders)', () => {
      const vector = SDK_V3_VECTORS[4]
      if (!vector) throw new Error('missing vector')

      expect(
        verifyWebhookSignatureV3('POST', STATUS_URL, CALLBACK, [NONCE], [vector.sig], TOKEN),
      ).toBe(true)
    })

    it('rejects a tampered body field', () => {
      const vector = SDK_V3_VECTORS[4]
      if (!vector) throw new Error('missing vector')

      expect(
        verifyWebhookSignatureV3(
          'POST',
          STATUS_URL,
          { ...CALLBACK, Status: 'failed' },
          NONCE,
          vector.sig,
          TOKEN,
        ),
      ).toBe(false)
    })

    it('rejects an added body field', () => {
      const vector = SDK_V3_VECTORS[4]
      if (!vector) throw new Error('missing vector')

      expect(
        verifyWebhookSignatureV3(
          'POST',
          STATUS_URL,
          { ...CALLBACK, Units: '1' },
          NONCE,
          vector.sig,
          TOKEN,
        ),
      ).toBe(false)
    })

    it('rejects a different URL, nonce, method or token', () => {
      const vector = SDK_V3_VECTORS[4]
      if (!vector) throw new Error('missing vector')
      const { sig } = vector

      expect(
        verifyWebhookSignatureV3('POST', `${STATUS_URL}/other`, CALLBACK, NONCE, sig, TOKEN),
      ).toBe(false)
      expect(verifyWebhookSignatureV3('POST', STATUS_URL, CALLBACK, `${NONCE}1`, sig, TOKEN)).toBe(
        false,
      )
      expect(verifyWebhookSignatureV3('GET', STATUS_URL, CALLBACK, NONCE, sig, TOKEN)).toBe(false)
      expect(
        verifyWebhookSignatureV3('POST', STATUS_URL, CALLBACK, NONCE, sig, 'other-token'),
      ).toBe(false)
    })

    it('rejects a tampered query string on GET', () => {
      const vector = SDK_V3_VECTORS[1]
      if (!vector) throw new Error('missing vector')

      expect(
        verifyWebhookSignatureV3('GET', `${STATUS_URL}?b=3&a=1&a=0`, {}, NONCE, vector.sig, TOKEN),
      ).toBe(false)
    })

    it.each([
      ['a missing nonce', undefined, 'sig'],
      ['an empty nonce', '', 'sig'],
      ['a null nonce (Headers.get)', null, 'sig'],
      ['a repeated nonce header', [NONCE, NONCE], 'sig'],
      ['a missing signature', NONCE, undefined],
      ['an empty signature', NONCE, ''],
    ])('returns false (never throws) for %s', (_label, nonce, signature) => {
      expect(verifyWebhookSignatureV3('POST', STATUS_URL, CALLBACK, nonce, signature, TOKEN)).toBe(
        false,
      )
    })

    it.each(['PUT', 'DELETE', ''])('returns false for the method %j', (method) => {
      const vector = SDK_V3_VECTORS[0]
      if (!vector) throw new Error('missing vector')

      expect(verifyWebhookSignatureV3(method, STATUS_URL, {}, NONCE, vector.sig, TOKEN)).toBe(false)
    })

    it.each(['/plivo/status', 'ftp://example.com/plivo/status', 'not a url', 'https://'])(
      'returns false for the non-absolute-http URL %j',
      (url) => {
        expect(verifyWebhookSignatureV3('POST', url, {}, NONCE, 'sig', TOKEN)).toBe(false)
      },
    )

    it('rejects a signature of a different length without throwing', () => {
      expect(verifyWebhookSignatureV3('POST', STATUS_URL, CALLBACK, NONCE, 'short', TOKEN)).toBe(
        false,
      )
    })

    it('defaults the token to PLIVO_AUTH_TOKEN, read on each call', () => {
      const vector = SDK_V3_VECTORS[4]
      if (!vector) throw new Error('missing vector')
      process.env.PLIVO_AUTH_TOKEN = TOKEN

      expect(verifyWebhookSignatureV3('POST', STATUS_URL, CALLBACK, NONCE, vector.sig)).toBe(true)

      process.env.PLIVO_AUTH_TOKEN = 'rotated-token'
      expect(verifyWebhookSignatureV3('POST', STATUS_URL, CALLBACK, NONCE, vector.sig)).toBe(false)
    })

    it('throws a tagged config-missing error when no token is configured (never verifies with an empty key)', () => {
      const emptyKeySig = createHmac('sha256', '').update(`${STATUS_URL}.${NONCE}`).digest('base64')

      expect(() =>
        verifyWebhookSignatureV3('POST', STATUS_URL, {}, NONCE, emptyKeySig, ''),
      ).toThrow(
        expect.objectContaining({
          statusCode: 503,
          errorKey: 'config.notConfigured',
          message: expect.stringContaining('PLIVO_AUTH_TOKEN is not set'),
        }),
      )
    })
  })

  describe('verifyWebhookSignatureV2', () => {
    it('accepts the SDK-verified V2 signature (query string ignored)', () => {
      expect(verifyWebhookSignatureV2(`${STATUS_URL}?ignored=1`, NONCE, SDK_V2_SIG, TOKEN)).toBe(
        true,
      )
      expect(verifyWebhookSignatureV2(STATUS_URL, NONCE, SDK_V2_SIG, TOKEN)).toBe(true)
    })

    it('matches the documented signed string (URL followed directly by the nonce)', () => {
      const sig = createHmac('sha256', TOKEN).update(`${STATUS_URL}${NONCE}`).digest('base64')

      expect(sig).toBe(SDK_V2_SIG)
    })

    it('accepts single-element array headers and Headers.get() values', () => {
      const headers = new Headers({
        [PLIVO_SIGNATURE_V2_NONCE_HEADER]: NONCE,
        [PLIVO_SIGNATURE_V2_HEADER]: SDK_V2_SIG,
      })

      expect(verifyWebhookSignatureV2(STATUS_URL, [NONCE], [SDK_V2_SIG], TOKEN)).toBe(true)
      expect(
        verifyWebhookSignatureV2(
          STATUS_URL,
          headers.get(PLIVO_SIGNATURE_V2_NONCE_HEADER),
          headers.get(PLIVO_SIGNATURE_V2_HEADER),
          TOKEN,
        ),
      ).toBe(true)
    })

    it('rejects a different path, nonce or token', () => {
      expect(verifyWebhookSignatureV2(`${STATUS_URL}/x`, NONCE, SDK_V2_SIG, TOKEN)).toBe(false)
      expect(verifyWebhookSignatureV2(STATUS_URL, `${NONCE}0`, SDK_V2_SIG, TOKEN)).toBe(false)
      expect(verifyWebhookSignatureV2(STATUS_URL, NONCE, SDK_V2_SIG, 'other-token')).toBe(false)
    })

    it('does not accept a comma-separated list (V2 carries one signature)', () => {
      expect(verifyWebhookSignatureV2(STATUS_URL, NONCE, `x, ${SDK_V2_SIG}`, TOKEN)).toBe(false)
    })

    it.each([
      ['a missing nonce', undefined, SDK_V2_SIG],
      ['a repeated signature header', NONCE, [SDK_V2_SIG, SDK_V2_SIG]],
      ['a missing signature', NONCE, null],
    ])('returns false (never throws) for %s', (_label, nonce, signature) => {
      expect(verifyWebhookSignatureV2(STATUS_URL, nonce, signature, TOKEN)).toBe(false)
    })

    it('returns false for a relative URL', () => {
      expect(verifyWebhookSignatureV2('/plivo/status', NONCE, SDK_V2_SIG, TOKEN)).toBe(false)
    })

    it('defaults the token to PLIVO_AUTH_TOKEN', () => {
      process.env.PLIVO_AUTH_TOKEN = TOKEN

      expect(verifyWebhookSignatureV2(STATUS_URL, NONCE, SDK_V2_SIG)).toBe(true)
    })

    it('throws a tagged config-missing error when no token is configured', () => {
      expect(() => verifyWebhookSignatureV2(STATUS_URL, NONCE, SDK_V2_SIG)).toThrow(
        expect.objectContaining({ statusCode: 503, errorKey: 'config.notConfigured' }),
      )
    })
  })
})
