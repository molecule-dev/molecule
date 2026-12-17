/**
 * Tests for Shopify webhook HMAC verification.
 *
 * @module
 */

import { createHmac } from 'node:crypto'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import {
  SHOPIFY_HMAC_HEADER,
  SHOPIFY_WEBHOOK_ID_HEADER,
  verifyWebhookSignature,
} from '../webhook.js'

const SECRET = 'test-shopify-webhook-secret'
const NON_ASCII = `caf${String.fromCodePoint(0xe9)} ${String.fromCodePoint(0x2615)}`
const BODY = `{"id":820982911946154508,"email":"jon@example.com","note":"${NON_ASCII}"}`

/**
 * Signs a body the way Shopify documents it.
 * @param body - The raw body.
 * @param secret - The signing secret.
 * @returns The base64 HMAC-SHA256 digest.
 */
const sign = (body: string | Buffer, secret = SECRET): string =>
  createHmac('sha256', secret).update(body).digest('base64')

describe('verifyWebhookSignature', () => {
  const originalEnv = process.env

  beforeEach(() => {
    process.env = { ...originalEnv }
    delete process.env.SHOPIFY_WEBHOOK_SECRET
    delete process.env.SHOPIFY_CLIENT_SECRET
  })

  afterEach(() => {
    process.env = originalEnv
  })

  it('names the lower-case headers Shopify sends', () => {
    expect(SHOPIFY_HMAC_HEADER).toBe('x-shopify-hmac-sha256')
    expect(SHOPIFY_WEBHOOK_ID_HEADER).toBe('x-shopify-webhook-id')
  })

  describe('authentic deliveries', () => {
    it('accepts a correctly signed string body', () => {
      expect(verifyWebhookSignature(BODY, sign(BODY), SECRET)).toBe(true)
    })

    it('accepts the raw body as a Buffer and signs non-ASCII by its UTF-8 bytes', () => {
      const raw = Buffer.from(BODY, 'utf8')
      expect(verifyWebhookSignature(raw, sign(raw), SECRET)).toBe(true)
      expect(verifyWebhookSignature(raw, sign(BODY), SECRET)).toBe(true)
    })

    it('accepts a header with surrounding whitespace', () => {
      expect(verifyWebhookSignature(BODY, ` ${sign(BODY)} `, SECRET)).toBe(true)
    })

    it('reads SHOPIFY_WEBHOOK_SECRET on each call', () => {
      process.env.SHOPIFY_WEBHOOK_SECRET = SECRET
      expect(verifyWebhookSignature(BODY, sign(BODY))).toBe(true)
      process.env.SHOPIFY_WEBHOOK_SECRET = 'rotated'
      expect(verifyWebhookSignature(BODY, sign(BODY))).toBe(false)
      expect(verifyWebhookSignature(BODY, sign(BODY, 'rotated'))).toBe(true)
    })

    it('falls back to SHOPIFY_CLIENT_SECRET (what Shopify signs app webhooks with)', () => {
      process.env.SHOPIFY_CLIENT_SECRET = 'client-secret'
      expect(verifyWebhookSignature(BODY, sign(BODY, 'client-secret'))).toBe(true)
    })

    it('prefers the explicit secret, then SHOPIFY_WEBHOOK_SECRET, over SHOPIFY_CLIENT_SECRET', () => {
      process.env.SHOPIFY_WEBHOOK_SECRET = 'webhook-secret'
      process.env.SHOPIFY_CLIENT_SECRET = 'client-secret'
      expect(verifyWebhookSignature(BODY, sign(BODY, 'webhook-secret'))).toBe(true)
      expect(verifyWebhookSignature(BODY, sign(BODY, 'client-secret'))).toBe(false)
      expect(verifyWebhookSignature(BODY, sign(BODY, SECRET), SECRET)).toBe(true)
    })
  })

  describe('rejected deliveries (false, never a throw)', () => {
    it('rejects a signature made with another secret', () => {
      expect(verifyWebhookSignature(BODY, sign(BODY, 'attacker'), SECRET)).toBe(false)
    })

    it('rejects a tampered body', () => {
      expect(verifyWebhookSignature(`${BODY} `, sign(BODY), SECRET)).toBe(false)
      expect(verifyWebhookSignature(BODY.replace('jon', 'eve'), sign(BODY), SECRET)).toBe(false)
    })

    it('rejects a body that was parsed and re-serialized', () => {
      const reserialized = JSON.stringify(JSON.parse(BODY))
      expect(reserialized).not.toBe(BODY)
      expect(verifyWebhookSignature(reserialized, sign(BODY), SECRET)).toBe(false)
    })

    it.each([
      ['a missing header', undefined],
      ['a null header', null],
      ['an empty header', ''],
      ['a repeated header', [sign(BODY), sign(BODY)]],
      ['a hex digest', createHmac('sha256', SECRET).update(BODY).digest('hex')],
      ['a truncated digest', sign(BODY).slice(0, 20)],
      ['a digest with an extra character', `${sign(BODY)}A`],
      ['base64url characters', sign(BODY).replace(/\+/g, '-').replace(/\//g, '_')],
      ['a SHA-1 length digest', createHmac('sha1', SECRET).update(BODY).digest('base64')],
    ])('rejects %s', (_label, header) => {
      expect(verifyWebhookSignature(BODY, header as string | string[] | undefined, SECRET)).toBe(
        false,
      )
    })
  })

  describe('server mistakes (throw)', () => {
    it('throws a tagged config error when no secret is configured', () => {
      let thrown: unknown
      try {
        verifyWebhookSignature(BODY, sign(BODY))
      } catch (error) {
        thrown = error
      }
      const tagged = thrown as Error & { statusCode?: number; errorKey?: string }
      expect(tagged).toBeInstanceOf(Error)
      expect(tagged.statusCode).toBe(503)
      expect(tagged.errorKey).toBe('config.notConfigured')
      expect(tagged.message).toContain('SHOPIFY_WEBHOOK_SECRET is not set')
    })

    it('treats an empty explicit secret and blank env secrets as unset', () => {
      process.env.SHOPIFY_WEBHOOK_SECRET = '  '
      expect(() => verifyWebhookSignature(BODY, sign(BODY), '')).toThrow(
        /SHOPIFY_WEBHOOK_SECRET is not set/,
      )
    })

    it('throws a TypeError naming express.raw for a parsed body', () => {
      expect(() =>
        verifyWebhookSignature(JSON.parse(BODY) as unknown as string, sign(BODY), SECRET),
      ).toThrow(/express\.raw/)
      expect(() =>
        verifyWebhookSignature(undefined as unknown as string, sign(BODY), SECRET),
      ).toThrow(TypeError)
    })
  })
})
