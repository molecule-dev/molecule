/**
 * Tests for Mux webhook signature verification.
 *
 * Expected signatures are computed here with `node:crypto` directly (not via
 * the bond's own helper) so the tests pin Mux's documented scheme:
 * HMAC-SHA256 over `${t}.${rawBody}`, hex-encoded.
 */
import { createHmac } from 'node:crypto'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { MuxWebhookSignatureError } from '../errors.js'
import type { MuxWebhookEvent } from '../types.js'
import { computeWebhookSignature, getWebhookStreamStatus, verifyWebhookEvent } from '../webhook.js'

const SECRET = 'whsec-test-secret'
const NOW = 1_700_000_000
const BODY = JSON.stringify({
  type: 'video.asset.ready',
  id: 'evt123',
  created_at: '2026-12-17T10:00:00.000000Z',
  object: { type: 'asset', id: 'asset123' },
  data: { id: 'asset123', status: 'ready', playback_ids: [{ id: 'play123', policy: 'public' }] },
})

/**
 * Signs a body the way Mux does.
 * @param body - Raw body.
 * @param timestamp - Unix seconds.
 * @param secret - Signing secret.
 * @returns The hex signature.
 */
const sign = (body: string, timestamp = NOW, secret = SECRET): string =>
  createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex')

/**
 * Captures a synchronous throw.
 * @param fn - The function expected to throw.
 * @returns The thrown value.
 */
const thrownBy = (fn: () => unknown): unknown => {
  try {
    fn()
  } catch (error) {
    return error
  }
  throw new Error('expected the function to throw')
}

describe('Mux webhooks', () => {
  const originalEnv = process.env

  beforeEach(() => {
    process.env = { ...originalEnv }
    process.env.MUX_WEBHOOK_SECRET = SECRET
  })

  afterEach(() => {
    process.env = originalEnv
  })

  describe('computeWebhookSignature', () => {
    it('matches HMAC-SHA256 over `${t}.${rawBody}` for string and Buffer bodies', () => {
      expect(computeWebhookSignature(NOW, BODY, SECRET)).toBe(sign(BODY))
      expect(computeWebhookSignature(String(NOW), Buffer.from(BODY), SECRET)).toBe(sign(BODY))
    })
  })

  describe('verifyWebhookEvent', () => {
    it('returns the parsed event for a valid signature', () => {
      const event = verifyWebhookEvent(BODY, `t=${NOW},v1=${sign(BODY)}`, { now: NOW })

      expect(event).toEqual({
        type: 'video.asset.ready',
        id: 'evt123',
        created_at: '2026-12-17T10:00:00.000000Z',
        object: { type: 'asset', id: 'asset123' },
        data: {
          id: 'asset123',
          status: 'ready',
          playback_ids: [{ id: 'play123', policy: 'public' }],
        },
      })
    })

    it('accepts a Buffer body, uppercase hex, spaces, and several v1 entries', () => {
      const header = ` t=${NOW}, v1=${'0'.repeat(64)}, v1=${sign(BODY).toUpperCase()}`

      expect(verifyWebhookEvent(Buffer.from(BODY), header, { now: NOW }).type).toBe(
        'video.asset.ready',
      )
    })

    it('uses the secret option over MUX_WEBHOOK_SECRET', () => {
      delete process.env.MUX_WEBHOOK_SECRET
      const header = `t=${NOW},v1=${sign(BODY, NOW, 'other-secret')}`

      expect(verifyWebhookEvent(BODY, header, { now: NOW, secret: 'other-secret' }).id).toBe(
        'evt123',
      )
    })

    it('throws config.notConfigured when no secret is configured', () => {
      delete process.env.MUX_WEBHOOK_SECRET

      const error = thrownBy(() => verifyWebhookEvent(BODY, `t=${NOW},v1=${sign(BODY)}`))

      expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
      expect(String((error as Error).message)).toContain('MUX_WEBHOOK_SECRET is not set')
    })

    it.each([
      ['missing_header', undefined],
      ['missing_header', null],
      ['missing_header', ''],
      ['malformed_header', `v1=${sign(BODY)}`],
      ['malformed_header', `t=${NOW}`],
      ['malformed_header', `t=abc,v1=${sign(BODY)}`],
      ['malformed_header', `t=${NOW},v1=not-hex`],
      ['malformed_header', `t=${NOW},v0=${sign(BODY)}`],
      ['malformed_header', 'garbage'],
    ])('fails with %s for header %j', (reason, header) => {
      const error = thrownBy(() => verifyWebhookEvent(BODY, header, { now: NOW }))

      expect(error).toBeInstanceOf(MuxWebhookSignatureError)
      expect((error as MuxWebhookSignatureError).reason).toBe(reason)
    })

    it.each([
      ['a tampered body', `${BODY} `, sign(BODY)],
      ['a wrong secret', BODY, sign(BODY, NOW, 'wrong-secret')],
      ['a signature for another timestamp', BODY, sign(BODY, NOW + 1)],
    ])('fails with signature_mismatch for %s', (_label, body, signature) => {
      const error = thrownBy(() =>
        verifyWebhookEvent(body, `t=${NOW},v1=${signature}`, { now: NOW }),
      )

      expect(error).toBeInstanceOf(MuxWebhookSignatureError)
      expect((error as MuxWebhookSignatureError).reason).toBe('signature_mismatch')
    })

    it.each([NOW - 301, NOW + 301])(
      'rejects timestamp %i outside the default 300 s tolerance',
      (t) => {
        const error = thrownBy(() =>
          verifyWebhookEvent(BODY, `t=${t},v1=${sign(BODY, t)}`, { now: NOW }),
        )

        expect(error).toBeInstanceOf(MuxWebhookSignatureError)
        expect((error as MuxWebhookSignatureError).reason).toBe('timestamp_out_of_tolerance')
      },
    )

    it('accepts the tolerance boundary and honors a custom tolerance', () => {
      const t = NOW - 300
      expect(verifyWebhookEvent(BODY, `t=${t},v1=${sign(BODY, t)}`, { now: NOW }).type).toBe(
        'video.asset.ready',
      )
      expect(
        thrownBy(() =>
          verifyWebhookEvent(BODY, `t=${t},v1=${sign(BODY, t)}`, {
            now: NOW,
            toleranceSeconds: 60,
          }),
        ),
      ).toMatchObject({ reason: 'timestamp_out_of_tolerance' })
    })

    it('uses the real clock by default', () => {
      const t = Math.floor(Date.now() / 1000)

      expect(verifyWebhookEvent(BODY, `t=${t},v1=${sign(BODY, t)}`).id).toBe('evt123')
      expect(thrownBy(() => verifyWebhookEvent(BODY, `t=${NOW},v1=${sign(BODY)}`))).toMatchObject({
        reason: 'timestamp_out_of_tolerance',
      })
    })

    it.each([
      ['non-JSON', 'not json'],
      ['a JSON array', '[]'],
      ['an event without type', JSON.stringify({ data: {} })],
      ['an event without data', JSON.stringify({ type: 'video.asset.ready' })],
    ])('fails with invalid_body for a correctly signed %s body', (_label, body) => {
      const error = thrownBy(() =>
        verifyWebhookEvent(body, `t=${NOW},v1=${sign(body)}`, { now: NOW }),
      )

      expect(error).toBeInstanceOf(MuxWebhookSignatureError)
      expect((error as MuxWebhookSignatureError).reason).toBe('invalid_body')
    })

    it('omits optional envelope fields that are absent or malformed', () => {
      const body = JSON.stringify({
        type: 'video.upload.created',
        data: {},
        object: { type: 'upload' },
      })

      expect(verifyWebhookEvent(body, `t=${NOW},v1=${sign(body)}`, { now: NOW })).toEqual({
        type: 'video.upload.created',
        data: {},
      })
    })
  })

  describe('getWebhookStreamStatus', () => {
    /**
     * Builds an event.
     * @param type - Event type.
     * @param data - Event data.
     * @returns The event.
     */
    const event = (type: string, data: Record<string, unknown>): MuxWebhookEvent => ({ type, data })

    it.each([
      ['video.asset.created', 'preparing', 'processing'],
      ['video.asset.ready', 'ready', 'ready'],
      ['video.asset.errored', 'errored', 'error'],
      ['video.asset.updated', 'ready', 'ready'],
    ])('maps %s (%s) to %s', (type, status, expected) => {
      expect(getWebhookStreamStatus(event(type, { id: 'asset123', status }))).toEqual({
        streamId: 'asset123',
        status: expected,
      })
    })

    it.each([
      ['a track event', event('video.asset.track.ready', { id: 'track1', status: 'ready' })],
      ['a deletion', event('video.asset.deleted', { id: 'asset123', status: 'ready' })],
      [
        'an upload event',
        event('video.upload.asset_created', { id: 'up1', status: 'asset_created' }),
      ],
      ['an unknown status', event('video.asset.ready', { id: 'asset123', status: 'melting' })],
      ['a missing id', event('video.asset.ready', { status: 'ready' })],
    ])('returns undefined for %s', (_label, input) => {
      expect(getWebhookStreamStatus(input)).toBeUndefined()
    })
  })
})
