/**
 * Tests for HubSpot webhook signature v3 verification.
 *
 * @module
 */

import { createHmac } from 'node:crypto'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import {
  HUBSPOT_SIGNATURE_HEADER,
  HUBSPOT_TIMESTAMP_HEADER,
  HUBSPOT_WEBHOOK_TOLERANCE_MS,
  type HubSpotWebhookVerifyParams,
  verifyWebhookSignature,
} from '../webhook.js'

const SECRET = 'test-hubspot-client-secret'
const URL_CALLED = 'https://api.example.com/webhooks/hubspot?portal=42'
const BODY =
  '[{"eventId":1,"subscriptionId":2,"portalId":42,"subscriptionType":"contact.creation","objectId":51}]'
const NOW = 1_766_000_000_000
const TIMESTAMP = String(NOW - 1_000)

/**
 * Signs a request the way HubSpot documents signature v3.
 * @param source - The exact `method + uri + body + timestamp` string HubSpot signs.
 * @param secret - The client secret.
 * @returns The base64 signature.
 */
const sign = (source: string, secret = SECRET): string =>
  createHmac('sha256', secret).update(source, 'utf8').digest('base64')

/**
 * Builds verification params for a correctly signed request, with overrides.
 * @param overrides - Fields to replace.
 * @returns The params.
 */
const signed = (
  overrides: Partial<HubSpotWebhookVerifyParams> = {},
): HubSpotWebhookVerifyParams => ({
  method: 'POST',
  url: URL_CALLED,
  rawBody: BODY,
  signature: sign(`POST${URL_CALLED}${BODY}${TIMESTAMP}`),
  timestamp: TIMESTAMP,
  clientSecret: SECRET,
  now: NOW,
  ...overrides,
})

describe('verifyWebhookSignature', () => {
  const originalEnv = process.env

  beforeEach(() => {
    process.env = { ...originalEnv }
    delete process.env.HUBSPOT_CLIENT_SECRET
  })

  afterEach(() => {
    process.env = originalEnv
  })

  it('names the lower-case headers HubSpot sends', () => {
    expect(HUBSPOT_SIGNATURE_HEADER).toBe('x-hubspot-signature-v3')
    expect(HUBSPOT_TIMESTAMP_HEADER).toBe('x-hubspot-request-timestamp')
    expect(HUBSPOT_WEBHOOK_TOLERANCE_MS).toBe(300_000)
  })

  describe('authentic requests', () => {
    it('accepts a correctly signed, fresh request', () => {
      expect(verifyWebhookSignature(signed())).toBe(true)
    })

    it('accepts the raw body as a Buffer', () => {
      expect(verifyWebhookSignature(signed({ rawBody: Buffer.from(BODY, 'utf8') }))).toBe(true)
    })

    it('signs a non-ASCII body by its UTF-8 bytes', () => {
      const body = '[{"propertyValue":"Zoë — café ✓"}]'
      const params = signed({
        rawBody: Buffer.from(body, 'utf8'),
        signature: sign(`POST${URL_CALLED}${body}${TIMESTAMP}`),
      })

      expect(verifyWebhookSignature(params)).toBe(true)
      expect(verifyWebhookSignature({ ...params, rawBody: body })).toBe(true)
    })

    it('compares the method upper-case', () => {
      expect(verifyWebhookSignature(signed({ method: 'post' }))).toBe(true)
    })

    it('reads HUBSPOT_CLIENT_SECRET when no clientSecret is passed, on each call', () => {
      process.env.HUBSPOT_CLIENT_SECRET = SECRET

      expect(verifyWebhookSignature(signed({ clientSecret: undefined }))).toBe(true)

      process.env.HUBSPOT_CLIENT_SECRET = 'rotated-secret'
      expect(verifyWebhookSignature(signed({ clientSecret: undefined }))).toBe(false)
    })

    it('verifies a GET request with an empty body', () => {
      const params = signed({
        method: 'GET',
        rawBody: '',
        signature: sign(`GET${URL_CALLED}${TIMESTAMP}`),
      })

      expect(verifyWebhookSignature(params)).toBe(true)
    })

    it('decodes the URI escapes HubSpot decodes before signing', () => {
      const encoded =
        'https://api.example.com/hooks%2Fhubspot?next=%3A%40%21%24%27%28%29%2a%2C%3B%3F'
      const decoded = "https://api.example.com/hooks/hubspot?next=:@!$'()*,;?"

      expect(
        verifyWebhookSignature(
          signed({ url: encoded, signature: sign(`POST${decoded}${BODY}${TIMESTAMP}`) }),
        ),
      ).toBe(true)
    })

    it('keeps every other escape as sent', () => {
      const url = 'https://api.example.com/hooks?name=Ada%20Lovelace%26co'

      expect(
        verifyWebhookSignature(signed({ url, signature: sign(`POST${url}${BODY}${TIMESTAMP}`) })),
      ).toBe(true)
      expect(
        verifyWebhookSignature(
          signed({
            url,
            signature: sign(
              `POSThttps://api.example.com/hooks?name=Ada Lovelace&co${BODY}${TIMESTAMP}`,
            ),
          }),
        ),
      ).toBe(false)
    })
  })

  describe('rejected requests', () => {
    it.each([
      ['a changed body', { rawBody: BODY.replace('51', '52') }],
      ['a changed URL', { url: 'https://api.example.com/webhooks/hubspot?portal=43' }],
      ['a changed method', { method: 'PUT' }],
      ['a changed timestamp', { timestamp: String(NOW - 2_000) }],
      ['the wrong secret', { clientSecret: 'another-secret' }],
    ])('rejects %s', (_label, overrides) => {
      expect(verifyWebhookSignature(signed(overrides))).toBe(false)
    })

    it('rejects a request signed more than five minutes ago', () => {
      const timestamp = String(NOW - HUBSPOT_WEBHOOK_TOLERANCE_MS - 1)
      const params = signed({ timestamp, signature: sign(`POST${URL_CALLED}${BODY}${timestamp}`) })

      expect(verifyWebhookSignature(params)).toBe(false)
    })

    it('accepts a request signed exactly five minutes ago', () => {
      const timestamp = String(NOW - HUBSPOT_WEBHOOK_TOLERANCE_MS)
      const params = signed({ timestamp, signature: sign(`POST${URL_CALLED}${BODY}${timestamp}`) })

      expect(verifyWebhookSignature(params)).toBe(true)
    })

    it('rejects a timestamp more than five minutes in the future', () => {
      const timestamp = String(NOW + HUBSPOT_WEBHOOK_TOLERANCE_MS + 1)
      const params = signed({ timestamp, signature: sign(`POST${URL_CALLED}${BODY}${timestamp}`) })

      expect(verifyWebhookSignature(params)).toBe(false)
    })

    it('rejects a timestamp in seconds instead of milliseconds', () => {
      const timestamp = String(Math.floor(NOW / 1000))
      const params = signed({ timestamp, signature: sign(`POST${URL_CALLED}${BODY}${timestamp}`) })

      expect(verifyWebhookSignature(params)).toBe(false)
    })

    it.each([
      ['a missing signature', { signature: undefined }],
      ['an empty signature', { signature: '' }],
      ['a repeated signature header', { signature: ['a', 'b'] }],
      ['a hex signature', { signature: createHmac('sha256', SECRET).update('x').digest('hex') }],
      ['a truncated signature', { signature: 'AAAA' }],
      ['a signature with junk characters', { signature: `${'!'.repeat(43)}=` }],
      ['a missing timestamp', { timestamp: undefined }],
      ['a repeated timestamp header', { timestamp: [TIMESTAMP, TIMESTAMP] }],
      ['a non-numeric timestamp', { timestamp: '2026-12-17T15:00:00Z' }],
    ])('rejects %s', (_label, overrides) => {
      expect(verifyWebhookSignature(signed(overrides as Partial<HubSpotWebhookVerifyParams>))).toBe(
        false,
      )
    })
  })

  describe('server-side mistakes', () => {
    it('throws the tagged config-missing error when no client secret is configured', () => {
      let error: unknown
      try {
        verifyWebhookSignature(signed({ clientSecret: undefined }))
      } catch (caught) {
        error = caught
      }

      expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
      expect((error as Error).message).toContain('HUBSPOT_CLIENT_SECRET')
    })

    it.each(['/webhooks/hubspot?portal=42', 'api.example.com/webhooks/hubspot', ''])(
      'throws a TypeError for the non-absolute url %j',
      (url) => {
        expect(() => verifyWebhookSignature(signed({ url }))).toThrow(/full URL HubSpot called/)
      },
    )

    it('throws a TypeError naming express.raw for a parsed body', () => {
      expect(() => verifyWebhookSignature(signed({ rawBody: JSON.parse(BODY) as never }))).toThrow(
        /express\.raw/,
      )
    })
  })
})
