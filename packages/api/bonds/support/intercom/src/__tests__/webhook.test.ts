/**
 * Tests for Intercom webhook signature verification (X-Hub-Signature / X-Hub-Signature-256).
 *
 * @module
 */

import { createHmac } from 'node:crypto'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import {
  INTERCOM_SIGNATURE_256_HEADER,
  INTERCOM_SIGNATURE_HEADER,
  verifyWebhookSignature,
} from '../index.js'

const SECRET = 'test-intercom-client-secret'
const BODY =
  '{"type":"notification_event","app_id":"ecahpwf5","id":"notif_1","topic":"conversation.user.created","data":{"item":{"type":"conversation","id":"147258369"}}}'

/**
 * Signs a body the way Intercom does: the hex HMAC of the raw body.
 * @param algorithm - `sha1` (X-Hub-Signature) or `sha256` (X-Hub-Signature-256).
 * @param body - The raw body.
 * @param secret - The client secret.
 * @returns The header value, e.g. `sha1=<hex>`.
 */
const sign = (
  algorithm: 'sha1' | 'sha256',
  body: string | Buffer = BODY,
  secret = SECRET,
): string => `${algorithm}=${createHmac(algorithm, secret).update(body).digest('hex')}`

describe('verifyWebhookSignature', () => {
  const originalEnv = process.env

  beforeEach(() => {
    process.env = { ...originalEnv }
    delete process.env.INTERCOM_CLIENT_SECRET
  })

  afterEach(() => {
    process.env = originalEnv
  })

  it('names the lower-case headers Intercom sends', () => {
    expect(INTERCOM_SIGNATURE_HEADER).toBe('x-hub-signature')
    expect(INTERCOM_SIGNATURE_256_HEADER).toBe('x-hub-signature-256')
  })

  describe('authentic requests', () => {
    it('accepts a correct X-Hub-Signature (sha1)', () => {
      expect(verifyWebhookSignature(BODY, sign('sha1'), SECRET)).toBe(true)
    })

    it('accepts a correct X-Hub-Signature-256 (sha256)', () => {
      expect(verifyWebhookSignature(BODY, sign('sha256'), SECRET)).toBe(true)
    })

    it('accepts the raw body as a Buffer and signs a non-ASCII body by its UTF-8 bytes', () => {
      const body = '{"text":"Merci, ça marche — 👍"}'
      expect(verifyWebhookSignature(Buffer.from(body, 'utf8'), sign('sha256', body), SECRET)).toBe(
        true,
      )
      expect(verifyWebhookSignature(body, sign('sha1', Buffer.from(body, 'utf8')), SECRET)).toBe(
        true,
      )
    })

    it('accepts an upper-case hex digest and surrounding whitespace', () => {
      const header = `sha256=${createHmac('sha256', SECRET).update(BODY).digest('hex').toUpperCase()}`
      expect(verifyWebhookSignature(BODY, ` ${header} `, SECRET)).toBe(true)
    })

    it('reads INTERCOM_CLIENT_SECRET on each call when no secret is passed', () => {
      process.env.INTERCOM_CLIENT_SECRET = SECRET
      expect(verifyWebhookSignature(BODY, sign('sha1'))).toBe(true)

      process.env.INTERCOM_CLIENT_SECRET = 'rotated-secret'
      expect(verifyWebhookSignature(BODY, sign('sha1'))).toBe(false)
      expect(verifyWebhookSignature(BODY, sign('sha1', BODY, 'rotated-secret'))).toBe(true)
    })
  })

  describe('fails closed', () => {
    it('rejects a tampered body', () => {
      expect(verifyWebhookSignature(`${BODY} `, sign('sha256'), SECRET)).toBe(false)
      expect(verifyWebhookSignature(BODY.replace('notif_1', 'notif_2'), sign('sha1'), SECRET)).toBe(
        false,
      )
    })

    it('rejects a signature made with another secret', () => {
      expect(verifyWebhookSignature(BODY, sign('sha256', BODY, 'attacker-secret'), SECRET)).toBe(
        false,
      )
    })

    it('rejects a digest under the wrong algorithm prefix', () => {
      const sha1Hex = sign('sha1').slice('sha1='.length)
      const sha256Hex = sign('sha256').slice('sha256='.length)
      expect(verifyWebhookSignature(BODY, `sha256=${sha1Hex}`, SECRET)).toBe(false)
      expect(verifyWebhookSignature(BODY, `sha1=${sha256Hex}`, SECRET)).toBe(false)
    })

    it.each([
      ['a missing header', undefined],
      ['an empty header', ''],
      ['a repeated header', [sign('sha1'), sign('sha1')]],
      ['a bare hex digest', sign('sha1').slice('sha1='.length)],
      ['an unknown algorithm', sign('sha256').replace('sha256=', 'md5=')],
      ['a truncated digest', sign('sha256').slice(0, -2)],
      ['non-hex characters', `sha1=${'z'.repeat(40)}`],
      ['a base64 digest', `sha256=${createHmac('sha256', SECRET).update(BODY).digest('base64')}`],
    ])('returns false for %s', (_label, header) => {
      expect(verifyWebhookSignature(BODY, header, SECRET)).toBe(false)
    })
  })

  describe('server mistakes throw', () => {
    it('throws the tagged config-missing error when no secret is configured', () => {
      expect(() => verifyWebhookSignature(BODY, sign('sha1'))).toThrow(/INTERCOM_CLIENT_SECRET/)
      try {
        verifyWebhookSignature(BODY, sign('sha1'), '')
      } catch (error) {
        expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
      }
      expect.assertions(2)
    })

    it('throws a TypeError naming express.raw for a parsed body', () => {
      expect(() =>
        verifyWebhookSignature(JSON.parse(BODY) as unknown as string, sign('sha1'), SECRET),
      ).toThrow(/express\.raw/)
    })
  })
})
