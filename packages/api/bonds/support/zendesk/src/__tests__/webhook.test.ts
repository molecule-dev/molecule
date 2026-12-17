/**
 * Tests for Zendesk webhook signature verification (X-Zendesk-Webhook-Signature + timestamp).
 *
 * @module
 */

import { createHmac } from 'node:crypto'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  verifyWebhookSignature,
  ZENDESK_SIGNATURE_HEADER,
  ZENDESK_SIGNATURE_TIMESTAMP_HEADER,
  ZENDESK_WEBHOOK_TOLERANCE_SECONDS,
} from '../index.js'

const SECRET = 'test-zendesk-signing-secret'
const NOW = new Date('2026-12-17T12:00:00Z')
const TIMESTAMP = '2026-12-17T11:59:30Z'
const BODY =
  '{"type":"zen:event-type:ticket.created","account_id":12514403,"detail":{"id":"35436","requester_id":"421337","status":"NEW"}}'

/**
 * Signs a body the way Zendesk does: base64(HMAC-SHA256(secret, timestamp + body)).
 * @param body - The raw body.
 * @param timestamp - The signature timestamp header.
 * @param secret - The signing secret.
 * @returns The signature header value.
 */
const sign = (body: string | Buffer = BODY, timestamp = TIMESTAMP, secret = SECRET): string =>
  createHmac('sha256', secret).update(timestamp).update(body).digest('base64')

describe('verifyWebhookSignature', () => {
  const originalEnv = process.env

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    process.env = { ...originalEnv }
    delete process.env.ZENDESK_WEBHOOK_SECRET
  })

  afterEach(() => {
    vi.useRealTimers()
    process.env = originalEnv
  })

  it('names the lower-case headers Zendesk sends and a 5-minute window', () => {
    expect(ZENDESK_SIGNATURE_HEADER).toBe('x-zendesk-webhook-signature')
    expect(ZENDESK_SIGNATURE_TIMESTAMP_HEADER).toBe('x-zendesk-webhook-signature-timestamp')
    expect(ZENDESK_WEBHOOK_TOLERANCE_SECONDS).toBe(300)
  })

  describe('authentic requests', () => {
    it('accepts a correct signature', () => {
      expect(verifyWebhookSignature(BODY, sign(), TIMESTAMP, SECRET)).toBe(true)
    })

    it('matches the documented form base64(HMACSHA256(TIMESTAMP + BODY))', () => {
      const documented = createHmac('sha256', SECRET)
        .update(TIMESTAMP + BODY)
        .digest('base64')
      expect(verifyWebhookSignature(BODY, documented, TIMESTAMP, SECRET)).toBe(true)
    })

    it('accepts the raw body as a Buffer and signs a non-ASCII body by its UTF-8 bytes', () => {
      const body = '{"comment":"Merci, ça marche — 👍"}'
      expect(verifyWebhookSignature(Buffer.from(body, 'utf8'), sign(body), TIMESTAMP, SECRET)).toBe(
        true,
      )
      expect(verifyWebhookSignature(body, sign(Buffer.from(body, 'utf8')), TIMESTAMP, SECRET)).toBe(
        true,
      )
    })

    it('accepts an empty body (a webhook that sends none)', () => {
      expect(verifyWebhookSignature('', sign(''), TIMESTAMP, SECRET)).toBe(true)
    })

    it("verifies Zendesk's test-webhook requests with the documented static secret", () => {
      const testSecret = 'dGhpc19zZWNyZXRfaXNfZm9yX3Rlc3Rpbmdfb25seQ=='
      expect(
        verifyWebhookSignature(BODY, sign(BODY, TIMESTAMP, testSecret), TIMESTAMP, testSecret),
      ).toBe(true)
    })

    it('accepts surrounding whitespace in the headers', () => {
      expect(verifyWebhookSignature(BODY, ` ${sign()} `, ` ${TIMESTAMP} `, SECRET)).toBe(true)
    })

    it('accepts a timestamp in Unix seconds and with a UTC offset or fraction', () => {
      for (const timestamp of [
        String(Math.floor(NOW.getTime() / 1000) - 10),
        '2026-12-17T13:59:00+02:00',
        '2026-12-17T11:59:59.123Z',
      ]) {
        expect(verifyWebhookSignature(BODY, sign(BODY, timestamp), timestamp, SECRET)).toBe(true)
      }
    })

    it('reads ZENDESK_WEBHOOK_SECRET on each call when no secret is passed', () => {
      process.env.ZENDESK_WEBHOOK_SECRET = SECRET
      expect(verifyWebhookSignature(BODY, sign(), TIMESTAMP)).toBe(true)

      process.env.ZENDESK_WEBHOOK_SECRET = 'rotated-secret'
      expect(verifyWebhookSignature(BODY, sign(), TIMESTAMP)).toBe(false)
      expect(verifyWebhookSignature(BODY, sign(BODY, TIMESTAMP, 'rotated-secret'), TIMESTAMP)).toBe(
        true,
      )
    })
  })

  describe('replay window', () => {
    it('accepts a timestamp exactly at the edge of the window, past or future', () => {
      const edge = ZENDESK_WEBHOOK_TOLERANCE_SECONDS * 1000
      for (const time of [NOW.getTime() - edge, NOW.getTime() + edge]) {
        const timestamp = new Date(time).toISOString()
        expect(verifyWebhookSignature(BODY, sign(BODY, timestamp), timestamp, SECRET)).toBe(true)
      }
    })

    it('refuses a correctly signed request older than the window (a replay)', () => {
      const stale = new Date(NOW.getTime() - (ZENDESK_WEBHOOK_TOLERANCE_SECONDS + 1) * 1000)
      const timestamp = stale.toISOString()
      expect(verifyWebhookSignature(BODY, sign(BODY, timestamp), timestamp, SECRET)).toBe(false)
    })

    it('refuses a correctly signed request dated beyond the window in the future', () => {
      const future = new Date(NOW.getTime() + (ZENDESK_WEBHOOK_TOLERANCE_SECONDS + 1) * 1000)
      const timestamp = future.toISOString()
      expect(verifyWebhookSignature(BODY, sign(BODY, timestamp), timestamp, SECRET)).toBe(false)
    })

    it('refuses a fresh timestamp swapped onto an old signature', () => {
      const old = '2026-12-17T10:00:00Z'
      expect(verifyWebhookSignature(BODY, sign(BODY, old), TIMESTAMP, SECRET)).toBe(false)
    })
  })

  describe('fails closed', () => {
    it('rejects a tampered body', () => {
      expect(verifyWebhookSignature(`${BODY} `, sign(), TIMESTAMP, SECRET)).toBe(false)
      expect(
        verifyWebhookSignature(BODY.replace('35436', '35437'), sign(), TIMESTAMP, SECRET),
      ).toBe(false)
    })

    it('rejects a signature made with another secret', () => {
      expect(
        verifyWebhookSignature(BODY, sign(BODY, TIMESTAMP, 'attacker-secret'), TIMESTAMP, SECRET),
      ).toBe(false)
    })

    it.each([
      ['a missing signature', undefined, TIMESTAMP],
      ['an empty signature', '', TIMESTAMP],
      ['a repeated signature', [sign(), sign()], TIMESTAMP],
      [
        'a hex signature',
        createHmac('sha256', SECRET)
          .update(TIMESTAMP + BODY)
          .digest('hex'),
        TIMESTAMP,
      ],
      ['a truncated signature', sign().slice(0, -4), TIMESTAMP],
      ['a sha256= prefixed signature', `sha256=${sign()}`, TIMESTAMP],
      ['a missing timestamp', sign(), undefined],
      ['an empty timestamp', sign(BODY, ''), ''],
      ['a repeated timestamp', sign(), [TIMESTAMP, TIMESTAMP]],
      ['a date without a zone', sign(BODY, '2026-12-17T11:59:30'), '2026-12-17T11:59:30'],
      ['a free-form date', sign(BODY, 'Dec 17 2026 11:59:30'), 'Dec 17 2026 11:59:30'],
      ['an impossible date', sign(BODY, '2026-13-45T99:99:99Z'), '2026-13-45T99:99:99Z'],
    ])('returns false for %s', (_label, signature, timestamp) => {
      expect(verifyWebhookSignature(BODY, signature, timestamp, SECRET)).toBe(false)
    })
  })

  describe('server mistakes throw', () => {
    it('throws the tagged config-missing error when no secret is configured', () => {
      expect(() => verifyWebhookSignature(BODY, sign(), TIMESTAMP)).toThrow(
        /ZENDESK_WEBHOOK_SECRET/,
      )
      try {
        verifyWebhookSignature(BODY, sign(), TIMESTAMP, '')
      } catch (error) {
        expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
      }
      expect.assertions(2)
    })

    it('throws a TypeError naming express.raw for a parsed body', () => {
      expect(() =>
        verifyWebhookSignature(JSON.parse(BODY) as unknown as string, sign(), TIMESTAMP, SECRET),
      ).toThrow(/express\.raw/)
    })
  })
})
