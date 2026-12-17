import { generateKeyPairSync, type KeyObject, sign } from 'node:crypto'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  parseWebhookEvent,
  TELNYX_SIGNATURE_HEADER,
  TELNYX_TIMESTAMP_HEADER,
  TELNYX_WEBHOOK_TOLERANCE_SECONDS,
  TelnyxWebhookError,
  verifyWebhookSignature,
} from '../index.js'

/* ------------------------------------------------------------------ */
/*  Helpers                                                            */
/* ------------------------------------------------------------------ */

/**
 * Exports an Ed25519 public key as the base64 raw 32 bytes Telnyx shows.
 * @param key - The public key object.
 * @returns The base64 raw key.
 */
const rawPublicKeyBase64 = (key: KeyObject): string =>
  key.export({ format: 'der', type: 'spki' }).subarray(12).toString('base64')

const telnyxKeys = generateKeyPairSync('ed25519')
const otherKeys = generateKeyPairSync('ed25519')
const PUBLIC_KEY = rawPublicKeyBase64(telnyxKeys.publicKey)
const OTHER_PUBLIC_KEY = rawPublicKeyBase64(otherKeys.publicKey)

const NOW = new Date('2026-12-17T10:00:00.000Z')
const NOW_SECONDS = Math.floor(NOW.getTime() / 1000)

/**
 * Signs a body the way Telnyx does: Ed25519 over `"<timestamp>|<body>"`.
 * @param body - The raw body.
 * @param timestamp - Unix seconds.
 * @param privateKey - The signing key.
 * @returns The base64 signature.
 */
const signBody = (
  body: string,
  timestamp: number,
  privateKey: KeyObject = telnyxKeys.privateKey,
): string => sign(null, Buffer.from(`${timestamp}|${body}`, 'utf8'), privateKey).toString('base64')

/**
 * Builds signed webhook headers for a body.
 * @param body - The raw body.
 * @param timestamp - Unix seconds.
 * @returns The header record (lowercase keys, as Node delivers them).
 */
const signedHeaders = (body: string, timestamp = NOW_SECONDS): Record<string, string> => ({
  [TELNYX_SIGNATURE_HEADER]: signBody(body, timestamp),
  [TELNYX_TIMESTAMP_HEADER]: String(timestamp),
})

/**
 * Builds a Telnyx `message.*` webhook body.
 * @param eventType - The event type.
 * @param payload - Payload fields to replace.
 * @returns The JSON text.
 */
const eventBody = (eventType: string, payload: Record<string, unknown> = {}): string =>
  JSON.stringify({
    data: {
      event_type: eventType,
      id: 'b301ed3f-1490-491f-995f-6e64e69674d4',
      occurred_at: '2026-12-17T09:59:58.000+00:00',
      payload: {
        id: '40385f64-5717-4562-b3fc-2c963f66afa6',
        direction: 'outbound',
        type: 'SMS',
        from: { phone_number: '+15550001111' },
        to: [{ phone_number: '+15552223333', status: 'delivered' }],
        text: 'Hello!',
        errors: [],
        completed_at: '2026-12-17T09:59:57.000+00:00',
        ...payload,
      },
      record_type: 'event',
    },
    meta: { attempt: 1, delivered_to: 'https://api.example.com/webhooks/telnyx' },
  })

/* ------------------------------------------------------------------ */
/*  Tests                                                              */
/* ------------------------------------------------------------------ */

describe('@molecule/api-sms-telnyx webhooks', () => {
  beforeEach(() => {
    vi.stubEnv('TELNYX_PUBLIC_KEY', PUBLIC_KEY)
  })

  afterEach(() => {
    vi.unstubAllEnvs()
  })

  describe('verifyWebhookSignature', () => {
    it('accepts a valid signature over a string body', () => {
      const body = eventBody('message.finalized')

      expect(verifyWebhookSignature(body, signedHeaders(body), { now: NOW })).toBe(true)
    })

    it('accepts a Buffer body and a fetch Headers object', () => {
      const body = eventBody('message.sent')
      const headers = new Headers(signedHeaders(body))

      expect(verifyWebhookSignature(Buffer.from(body), headers, { now: NOW })).toBe(true)
    })

    it('reads header names case-insensitively from a plain record', () => {
      const body = eventBody('message.sent')
      const headers = {
        'Telnyx-Signature-Ed25519': signBody(body, NOW_SECONDS),
        'Telnyx-Timestamp': String(NOW_SECONDS),
      }

      expect(verifyWebhookSignature(body, headers, { now: NOW })).toBe(true)
    })

    it('uses an explicit publicKey over TELNYX_PUBLIC_KEY', () => {
      vi.stubEnv('TELNYX_PUBLIC_KEY', OTHER_PUBLIC_KEY)
      const body = eventBody('message.sent')

      expect(
        verifyWebhookSignature(body, signedHeaders(body), { now: NOW, publicKey: PUBLIC_KEY }),
      ).toBe(true)
    })

    it('rejects a tampered body', () => {
      const body = eventBody('message.finalized')
      const headers = signedHeaders(body)

      expect(verifyWebhookSignature(body.replace('Hello!', 'Hacked'), headers, { now: NOW })).toBe(
        false,
      )
    })

    it('rejects a signature made with another key', () => {
      const body = eventBody('message.finalized')
      const headers = {
        [TELNYX_SIGNATURE_HEADER]: signBody(body, NOW_SECONDS, otherKeys.privateKey),
        [TELNYX_TIMESTAMP_HEADER]: String(NOW_SECONDS),
      }

      expect(verifyWebhookSignature(body, headers, { now: NOW })).toBe(false)
    })

    it('rejects a signature whose timestamp header was changed', () => {
      const body = eventBody('message.finalized')
      const headers = {
        ...signedHeaders(body),
        [TELNYX_TIMESTAMP_HEADER]: String(NOW_SECONDS - 1),
      }

      expect(verifyWebhookSignature(body, headers, { now: NOW })).toBe(false)
    })

    it('rejects missing headers', () => {
      const body = eventBody('message.finalized')

      expect(verifyWebhookSignature(body, {}, { now: NOW })).toBe(false)
      expect(
        verifyWebhookSignature(
          body,
          { [TELNYX_SIGNATURE_HEADER]: signBody(body, NOW_SECONDS) },
          { now: NOW },
        ),
      ).toBe(false)
    })

    it('rejects a repeated (ambiguous) signature header', () => {
      const body = eventBody('message.finalized')
      const signature = signBody(body, NOW_SECONDS)

      expect(
        verifyWebhookSignature(
          body,
          {
            [TELNYX_SIGNATURE_HEADER]: [signature, signature],
            [TELNYX_TIMESTAMP_HEADER]: String(NOW_SECONDS),
          },
          { now: NOW },
        ),
      ).toBe(false)
    })

    it('rejects a non-numeric timestamp and a malformed signature', () => {
      const body = eventBody('message.finalized')

      expect(
        verifyWebhookSignature(
          body,
          {
            [TELNYX_SIGNATURE_HEADER]: signBody(body, NOW_SECONDS),
            [TELNYX_TIMESTAMP_HEADER]: 'now',
          },
          { now: NOW },
        ),
      ).toBe(false)
      expect(
        verifyWebhookSignature(
          body,
          {
            [TELNYX_SIGNATURE_HEADER]: Buffer.from('short').toString('base64'),
            [TELNYX_TIMESTAMP_HEADER]: String(NOW_SECONDS),
          },
          { now: NOW },
        ),
      ).toBe(false)
      expect(
        verifyWebhookSignature(
          body,
          {
            [TELNYX_SIGNATURE_HEADER]: 'not base64!',
            [TELNYX_TIMESTAMP_HEADER]: String(NOW_SECONDS),
          },
          { now: NOW },
        ),
      ).toBe(false)
    })

    it('rejects a timestamp older or newer than the 300 s default tolerance', () => {
      expect(TELNYX_WEBHOOK_TOLERANCE_SECONDS).toBe(300)
      const body = eventBody('message.finalized')
      const stale = NOW_SECONDS - 301
      const future = NOW_SECONDS + 301

      expect(verifyWebhookSignature(body, signedHeaders(body, stale), { now: NOW })).toBe(false)
      expect(verifyWebhookSignature(body, signedHeaders(body, future), { now: NOW })).toBe(false)
      expect(
        verifyWebhookSignature(body, signedHeaders(body, NOW_SECONDS - 300), { now: NOW }),
      ).toBe(true)
    })

    it('honors a custom tolerance and a numeric now', () => {
      const body = eventBody('message.finalized')
      const headers = signedHeaders(body, NOW_SECONDS - 30)

      expect(
        verifyWebhookSignature(body, headers, { now: NOW.getTime(), toleranceSeconds: 10 }),
      ).toBe(false)
      expect(
        verifyWebhookSignature(body, headers, { now: NOW.getTime(), toleranceSeconds: 60 }),
      ).toBe(true)
    })

    it('fails closed with the tagged config error when TELNYX_PUBLIC_KEY is unset', () => {
      vi.stubEnv('TELNYX_PUBLIC_KEY', undefined)
      const body = eventBody('message.finalized')

      let thrown: unknown
      try {
        verifyWebhookSignature(body, signedHeaders(body), { now: NOW })
      } catch (error) {
        thrown = error
      }

      expect(thrown).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
      expect((thrown as Error).message).toContain('TELNYX_PUBLIC_KEY')
    })

    it('throws an actionable error for a malformed public key', () => {
      vi.stubEnv('TELNYX_PUBLIC_KEY', 'not-a-key')
      const body = eventBody('message.finalized')

      expect(() => verifyWebhookSignature(body, signedHeaders(body), { now: NOW })).toThrow(
        'TELNYX_PUBLIC_KEY must be the base64 Ed25519 public key',
      )
    })

    it('refuses an already-parsed body object', () => {
      const body = eventBody('message.finalized')
      const parsed: unknown = JSON.parse(body)

      expect(() =>
        verifyWebhookSignature(parsed as string, signedHeaders(body), { now: NOW }),
      ).toThrow(TypeError)
    })

    it('rejects a negative tolerance with a RangeError', () => {
      const body = eventBody('message.finalized')

      expect(() =>
        verifyWebhookSignature(body, signedHeaders(body), { now: NOW, toleranceSeconds: -1 }),
      ).toThrow(RangeError)
    })
  })

  describe('parseWebhookEvent', () => {
    it('returns the event with the core status for an outbound message.finalized', () => {
      const body = eventBody('message.finalized')

      const event = parseWebhookEvent(body, signedHeaders(body), { now: NOW })

      expect(event.id).toBe('b301ed3f-1490-491f-995f-6e64e69674d4')
      expect(event.eventType).toBe('message.finalized')
      expect(event.occurredAt).toBe('2026-12-17T09:59:58.000+00:00')
      expect(event.message).toMatchObject({
        id: '40385f64-5717-4562-b3fc-2c963f66afa6',
        direction: 'outbound',
        from: '+15550001111',
        to: [{ phone_number: '+15552223333', status: 'delivered' }],
      })
      expect(event.status).toEqual({
        id: '40385f64-5717-4562-b3fc-2c963f66afa6',
        status: 'delivered',
        deliveredAt: new Date('2026-12-17T09:59:57.000Z'),
      })
      expect(event.body).toEqual(JSON.parse(body))
    })

    it('reports a failed delivery with its error text', () => {
      const body = eventBody('message.finalized', {
        to: [{ phone_number: '+15552223333', status: 'delivery_failed' }],
        errors: [
          { code: '40008', title: 'Undeliverable', detail: 'Carrier rejected the message.' },
        ],
      })

      const event = parseWebhookEvent(body, signedHeaders(body), { now: NOW })

      expect(event.status).toEqual({
        id: '40385f64-5717-4562-b3fc-2c963f66afa6',
        status: 'failed',
        error: '40008: Carrier rejected the message.',
      })
    })

    it('carries the message but no delivery status for an inbound message.received', () => {
      const body = eventBody('message.received', {
        direction: 'inbound',
        to: [{ phone_number: '+15550001111', status: 'webhook_delivered' }],
      })

      const event = parseWebhookEvent(body, signedHeaders(body), { now: NOW })

      expect(event.message?.direction).toBe('inbound')
      expect(event.status).toBeUndefined()
    })

    it('carries no message for a non-message event', () => {
      const body = JSON.stringify({
        data: { event_type: 'number_order.complete', id: 'evt-1', payload: { id: 'order-1' } },
      })

      const event = parseWebhookEvent(body, signedHeaders(body), { now: NOW })

      expect(event).toEqual({
        id: 'evt-1',
        eventType: 'number_order.complete',
        body: JSON.parse(body),
      })
    })

    it('throws a 400-tagged TelnyxWebhookError for an invalid signature', () => {
      const body = eventBody('message.finalized')
      const headers = signedHeaders(body)

      let thrown: unknown
      try {
        parseWebhookEvent(`${body} `, headers, { now: NOW })
      } catch (error) {
        thrown = error
      }

      expect(thrown).toBeInstanceOf(TelnyxWebhookError)
      expect(thrown).toMatchObject({
        name: 'TelnyxWebhookError',
        statusCode: 400,
        errorKey: 'webhook.invalidSignature',
      })
    })

    it('throws webhook.invalidPayload for a validly signed body that is not a Telnyx event', () => {
      const body = JSON.stringify({ hello: 'world' })

      expect(() => parseWebhookEvent(body, signedHeaders(body), { now: NOW })).toThrow(
        expect.objectContaining({ errorKey: 'webhook.invalidPayload', statusCode: 400 }),
      )
    })
  })
})
