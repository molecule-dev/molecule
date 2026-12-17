/**
 * Tests for WooCommerce webhook HMAC verification and ping detection.
 *
 * @module
 */

import { createHmac } from 'node:crypto'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import {
  isWebhookPing,
  verifyWebhookSignature,
  WOOCOMMERCE_DELIVERY_ID_HEADER,
  WOOCOMMERCE_SIGNATURE_HEADER,
  WOOCOMMERCE_TOPIC_HEADER,
} from '../webhook.js'

const SECRET = 'test-woocommerce-webhook-secret'
const NON_ASCII = `caf${String.fromCodePoint(0xe9)} ${String.fromCodePoint(0x2615)}`
const BODY = `{"id":727,"status":"processing","customer_note":"${NON_ASCII}"}`

/**
 * Signs a body the way WooCommerce does.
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
    delete process.env.WOOCOMMERCE_WEBHOOK_SECRET
    delete process.env.WOOCOMMERCE_CONSUMER_SECRET
  })

  afterEach(() => {
    process.env = originalEnv
  })

  it('names the lower-case headers WooCommerce sends', () => {
    expect(WOOCOMMERCE_SIGNATURE_HEADER).toBe('x-wc-webhook-signature')
    expect(WOOCOMMERCE_TOPIC_HEADER).toBe('x-wc-webhook-topic')
    expect(WOOCOMMERCE_DELIVERY_ID_HEADER).toBe('x-wc-webhook-delivery-id')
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

    it('accepts a plain Uint8Array body', () => {
      const raw = new Uint8Array(Buffer.from(BODY, 'utf8'))
      expect(verifyWebhookSignature(raw, sign(BODY), SECRET)).toBe(true)
    })

    it('accepts a header with surrounding whitespace', () => {
      expect(verifyWebhookSignature(BODY, ` ${sign(BODY)} `, SECRET)).toBe(true)
    })

    it('reads WOOCOMMERCE_WEBHOOK_SECRET on each call', () => {
      process.env.WOOCOMMERCE_WEBHOOK_SECRET = SECRET
      expect(verifyWebhookSignature(BODY, sign(BODY))).toBe(true)
      process.env.WOOCOMMERCE_WEBHOOK_SECRET = 'rotated'
      expect(verifyWebhookSignature(BODY, sign(BODY))).toBe(false)
      expect(verifyWebhookSignature(BODY, sign(BODY, 'rotated'))).toBe(true)
    })

    it('prefers the explicit secret over WOOCOMMERCE_WEBHOOK_SECRET', () => {
      process.env.WOOCOMMERCE_WEBHOOK_SECRET = 'env-secret'
      expect(verifyWebhookSignature(BODY, sign(BODY, 'explicit'), 'explicit')).toBe(true)
      expect(verifyWebhookSignature(BODY, sign(BODY, 'env-secret'), 'explicit')).toBe(false)
    })
  })

  describe('fails closed', () => {
    it.each([
      ['a missing header', undefined],
      ['a null header', null],
      ['an empty header', ''],
      ['a repeated header', [sign(BODY), sign(BODY)]],
      ['a hex digest', createHmac('sha256', SECRET).update(BODY).digest('hex')],
      ['a truncated digest', sign(BODY).slice(0, 20)],
      ['a digest without padding', sign(BODY).slice(0, -1)],
      ['a digest with junk', `${sign(BODY)}x`],
      ['a sha1 digest', createHmac('sha1', SECRET).update(BODY).digest('base64')],
    ])('rejects %s', (_label, header) => {
      expect(
        verifyWebhookSignature(BODY, header as string | string[] | null | undefined, SECRET),
      ).toBe(false)
    })

    it('rejects a tampered body', () => {
      expect(verifyWebhookSignature(BODY.replace('727', '728'), sign(BODY), SECRET)).toBe(false)
    })

    it('rejects a signature made with another secret', () => {
      expect(verifyWebhookSignature(BODY, sign(BODY, 'other'), SECRET)).toBe(false)
    })

    it('does not fall back to the consumer secret', () => {
      process.env.WOOCOMMERCE_CONSUMER_SECRET = SECRET
      expect(() => verifyWebhookSignature(BODY, sign(BODY))).toThrow(/WOOCOMMERCE_WEBHOOK_SECRET/)
    })
  })

  describe('server mistakes throw', () => {
    it('throws the tagged config error when no secret is configured', () => {
      let thrown: unknown
      try {
        verifyWebhookSignature(BODY, sign(BODY))
      } catch (error) {
        thrown = error
      }
      expect(thrown).toBeInstanceOf(Error)
      expect(thrown).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
      expect((thrown as Error).message).toContain('WOOCOMMERCE_WEBHOOK_SECRET')
      expect((thrown as Error).message).toContain('WooCommerce → Settings → Advanced → Webhooks')
    })

    it('treats a blank secret as missing', () => {
      process.env.WOOCOMMERCE_WEBHOOK_SECRET = '   '
      expect(() => verifyWebhookSignature(BODY, sign(BODY), '')).toThrow(
        /WOOCOMMERCE_WEBHOOK_SECRET/,
      )
    })

    it('throws a TypeError for a parsed body', () => {
      expect(() => verifyWebhookSignature(JSON.parse(BODY) as never, sign(BODY), SECRET)).toThrow(
        TypeError,
      )
      expect(() => verifyWebhookSignature({} as never, sign(BODY), SECRET)).toThrow(
        /raw request body/,
      )
    })
  })
})

describe('isWebhookPing', () => {
  it('recognizes the unsigned save-time request', () => {
    expect(isWebhookPing('webhook_id=12')).toBe(true)
    expect(isWebhookPing(Buffer.from('webhook_id=12'))).toBe(true)
  })

  it.each([
    ['a JSON delivery', BODY],
    ['an empty body', ''],
    ['extra fields', 'webhook_id=12&action=delete'],
    ['a non-numeric id', 'webhook_id=abc'],
    ['a JSON body naming a webhook', '{"webhook_id":12}'],
  ])('is false for %s', (_label, body) => {
    expect(isWebhookPing(body)).toBe(false)
  })

  it('throws a TypeError for a parsed body (the ping is form-encoded)', () => {
    expect(() => isWebhookPing({ webhook_id: '12' } as never)).toThrow(TypeError)
  })
})
