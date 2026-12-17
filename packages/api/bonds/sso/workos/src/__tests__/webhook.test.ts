/**
 * Tests for WorkOS webhook signature verification.
 *
 * @module
 */

import type * as NodeCrypto from 'node:crypto'
import { createHmac } from 'node:crypto'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('node:crypto', async (importOriginal) => {
  const actual = await importOriginal<typeof NodeCrypto>()
  return { ...actual, timingSafeEqual: vi.fn(actual.timingSafeEqual) }
})

import { timingSafeEqual } from 'node:crypto'

import {
  createWebhookSignatureHeader,
  parseSignatureHeader,
  verifyWebhookSignature,
  WORKOS_SIGNATURE_HEADER,
  WORKOS_WEBHOOK_TOLERANCE_MS,
} from '../index.js'
import { failureOf } from './helpers.js'

const SECRET = 'whsec_test_workos_secret'
const NOW = 1_714_056_250_498
const BODY = JSON.stringify({
  id: 'event_01HV1B8YQ3Y1Z9Q4R2T5W6X7Y8',
  event: 'connection.activated',
  data: { id: 'conn_01E4ZCR3C56J083X43JQXF3JK5', state: 'active' },
  created_at: '2024-04-25T14:44:10.498Z',
})

/**
 * Signs a body the way WorkOS documents it, independently of the bond:
 * hex HMAC-SHA256 of `${t}.${body}` keyed with the webhook secret.
 * @param timestamp - The `t` value (milliseconds).
 * @param body - The raw body.
 * @param secret - The signing secret.
 * @returns The `WorkOS-Signature` header value.
 */
const sign = (timestamp: number | string, body: string, secret = SECRET): string =>
  `t=${timestamp}, v1=${createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex')}`

describe('@molecule/api-sso-workos webhooks', () => {
  const originalEnv = process.env

  beforeEach(() => {
    vi.mocked(timingSafeEqual).mockClear()
    process.env = { ...originalEnv }
    process.env.WORKOS_WEBHOOK_SECRET = SECRET
  })

  afterEach(() => {
    process.env = originalEnv
  })

  describe('verifyWebhookSignature', () => {
    it('accepts a body signed as WorkOS documents (t in ms, hex HMAC of `${t}.${body}`)', () => {
      expect(WORKOS_SIGNATURE_HEADER).toBe('workos-signature')
      expect(
        verifyWebhookSignature({ rawBody: BODY, signatureHeader: sign(NOW, BODY), now: NOW }),
      ).toBe(true)
    })

    it('compares digests with timingSafeEqual on 32-byte buffers', () => {
      verifyWebhookSignature({ rawBody: BODY, signatureHeader: sign(NOW, BODY), now: NOW })

      expect(timingSafeEqual).toHaveBeenCalledTimes(1)
      const [a, b] = vi.mocked(timingSafeEqual).mock.calls[0] ?? []
      expect((a as Buffer).length).toBe(32)
      expect((b as Buffer).length).toBe(32)
    })

    it('accepts the raw body as a Buffer or a Uint8Array', () => {
      const header = sign(NOW, BODY)
      expect(
        verifyWebhookSignature({ rawBody: Buffer.from(BODY), signatureHeader: header, now: NOW }),
      ).toBe(true)
      expect(
        verifyWebhookSignature({
          rawBody: new TextEncoder().encode(BODY),
          signatureHeader: header,
          now: NOW,
        }),
      ).toBe(true)
    })

    it('verifies a Buffer that is a slice of a larger pool exactly over its own bytes', () => {
      const pool = Buffer.from(`xxxx${BODY}yyyy`)
      const slice = pool.subarray(4, 4 + Buffer.byteLength(BODY))
      expect(
        verifyWebhookSignature({ rawBody: slice, signatureHeader: sign(NOW, BODY), now: NOW }),
      ).toBe(true)
    })

    it('verifies multi-byte UTF-8 bodies byte-for-byte', () => {
      const body = JSON.stringify({ name: 'Zoë 中文 \u{1f600}' })
      expect(
        verifyWebhookSignature({ rawBody: body, signatureHeader: sign(NOW, body), now: NOW }),
      ).toBe(true)
    })

    it('rejects a body changed after signing (e.g. re-serialized JSON)', () => {
      const reserialized = JSON.stringify(JSON.parse(BODY), null, 2)
      expect(
        verifyWebhookSignature({
          rawBody: reserialized,
          signatureHeader: sign(NOW, BODY),
          now: NOW,
        }),
      ).toBe(false)
      expect(
        verifyWebhookSignature({ rawBody: `${BODY} `, signatureHeader: sign(NOW, BODY), now: NOW }),
      ).toBe(false)
    })

    it('rejects a signature made with another secret', () => {
      expect(
        verifyWebhookSignature({
          rawBody: BODY,
          signatureHeader: sign(NOW, BODY, 'whsec_other'),
          now: NOW,
        }),
      ).toBe(false)
    })

    it('rejects a valid digest whose timestamp was swapped (t is signed)', () => {
      const valid = sign(NOW, BODY)
      const swapped = valid.replace(`t=${NOW}`, `t=${NOW + 1}`)
      expect(verifyWebhookSignature({ rawBody: BODY, signatureHeader: swapped, now: NOW })).toBe(
        false,
      )
    })

    it('enforces the replay window in both directions (default 180 000 ms)', () => {
      expect(WORKOS_WEBHOOK_TOLERANCE_MS).toBe(180_000)
      const header = sign(NOW, BODY)
      const at = (now: number): boolean =>
        verifyWebhookSignature({ rawBody: BODY, signatureHeader: header, now })

      expect(at(NOW + 180_000)).toBe(true)
      expect(at(NOW + 180_001)).toBe(false)
      expect(at(NOW - 180_000)).toBe(true)
      expect(at(NOW - 180_001)).toBe(false)
    })

    it('uses Date.now() when no clock is injected', () => {
      expect(
        verifyWebhookSignature({ rawBody: BODY, signatureHeader: sign(Date.now(), BODY) }),
      ).toBe(true)
      expect(verifyWebhookSignature({ rawBody: BODY, signatureHeader: sign(NOW, BODY) })).toBe(
        false,
      )
    })

    it('honours a custom toleranceMs', () => {
      const header = sign(NOW, BODY)
      expect(
        verifyWebhookSignature({
          rawBody: BODY,
          signatureHeader: header,
          now: NOW + 5_000,
          toleranceMs: 1_000,
        }),
      ).toBe(false)
      expect(
        verifyWebhookSignature({
          rawBody: BODY,
          signatureHeader: header,
          now: NOW + 500,
          toleranceMs: 1_000,
        }),
      ).toBe(true)
    })

    it('accepts the header with or without spaces and in either part order', () => {
      const digest = sign(NOW, BODY).split('v1=')[1]
      for (const header of [
        `t=${NOW},v1=${digest}`,
        `  t=${NOW} ,  v1=${digest}  `,
        `v1=${digest}, t=${NOW}`,
        `t=${NOW}, v1=${digest?.toUpperCase()}`,
      ]) {
        expect(verifyWebhookSignature({ rawBody: BODY, signatureHeader: header, now: NOW })).toBe(
          true,
        )
      }
    })

    it('accepts when any one of several v1 digests matches', () => {
      const digest = sign(NOW, BODY).split('v1=')[1]
      const header = `t=${NOW}, v1=${'0'.repeat(64)}, v1=${digest}`
      expect(verifyWebhookSignature({ rawBody: BODY, signatureHeader: header, now: NOW })).toBe(
        true,
      )
    })

    it.each([
      ['undefined', undefined],
      ['null', null],
      ['a repeated header (array)', [`t=${NOW}, v1=${'a'.repeat(64)}`]],
      ['an empty string', ''],
      ['no t', `v1=${'a'.repeat(64)}`],
      ['no v1', `t=${NOW}`],
      ['an empty v1', `t=${NOW}, v1=`],
      ['a non-numeric t', `t=abc, v1=${'a'.repeat(64)}`],
      ['a negative t', `t=-5, v1=${'a'.repeat(64)}`],
      ['a fractional t', `t=1.5, v1=${'a'.repeat(64)}`],
      ['a 17-digit t', `t=${'9'.repeat(17)}, v1=${'a'.repeat(64)}`],
      ['garbage', 'not-a-signature'],
    ])('returns false (never throws) for %s', (_label, signatureHeader) => {
      expect(verifyWebhookSignature({ rawBody: BODY, signatureHeader, now: NOW })).toBe(false)
    })

    it('rejects a header with two t values even if one digest is valid', () => {
      const valid = sign(NOW, BODY)
      expect(
        verifyWebhookSignature({ rawBody: BODY, signatureHeader: `${valid}, t=${NOW}`, now: NOW }),
      ).toBe(false)
    })

    it.each([
      ['too short', 'a'.repeat(63)],
      ['too long', 'a'.repeat(66)],
      ['not hex', 'z'.repeat(64)],
    ])(
      'returns false for a v1 digest that is %s (no timingSafeEqual length throw)',
      (_label, v1) => {
        expect(
          verifyWebhookSignature({
            rawBody: BODY,
            signatureHeader: `t=${NOW}, v1=${v1}`,
            now: NOW,
          }),
        ).toBe(false)
        expect(timingSafeEqual).not.toHaveBeenCalled()
      },
    )

    it('reads WORKOS_WEBHOOK_SECRET at call time, and an explicit secret overrides it', () => {
      process.env.WORKOS_WEBHOOK_SECRET = 'whsec_rotated'
      expect(
        verifyWebhookSignature({
          rawBody: BODY,
          signatureHeader: sign(NOW, BODY, 'whsec_rotated'),
          now: NOW,
        }),
      ).toBe(true)
      expect(
        verifyWebhookSignature({
          rawBody: BODY,
          signatureHeader: sign(NOW, BODY),
          secret: SECRET,
          now: NOW,
        }),
      ).toBe(true)
    })

    it('throws the tagged 503 config error (not false) when no secret is configured', async () => {
      delete process.env.WORKOS_WEBHOOK_SECRET

      const error = await failureOf(() =>
        verifyWebhookSignature({ rawBody: BODY, signatureHeader: sign(NOW, BODY), now: NOW }),
      )
      expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
      expect((error as Error).message).toMatch(/WORKOS_WEBHOOK_SECRET is not set/)
    })

    it('throws a TypeError naming express.raw when given a parsed body', async () => {
      const parsed = JSON.parse(BODY) as unknown as string

      const error = await failureOf(() =>
        verifyWebhookSignature({ rawBody: parsed, signatureHeader: sign(NOW, BODY), now: NOW }),
      )
      expect(error).toBeInstanceOf(TypeError)
      expect((error as Error).message).toMatch(/RAW request body.*express\.raw/s)
    })

    it.each([[0], [-1], [Number.NaN], [Number.POSITIVE_INFINITY]])(
      'throws a RangeError for toleranceMs %s',
      (toleranceMs) => {
        expect(() =>
          verifyWebhookSignature({
            rawBody: BODY,
            signatureHeader: sign(NOW, BODY),
            now: NOW,
            toleranceMs,
          }),
        ).toThrow(RangeError)
      },
    )
  })

  describe('parseSignatureHeader', () => {
    it('returns the signed timestamp string, its number and every v1 digest', () => {
      expect(parseSignatureHeader(`t=${NOW}, v1=abc, v0=ignored, v1=def`)).toEqual({
        timestamp: String(NOW),
        issuedAt: NOW,
        signatures: ['abc', 'def'],
      })
    })

    it('returns null for a non-string header', () => {
      expect(parseSignatureHeader(['t=1, v1=a'])).toBeNull()
      expect(parseSignatureHeader(undefined)).toBeNull()
    })
  })

  describe('createWebhookSignatureHeader', () => {
    it('produces exactly the header WorkOS would send', () => {
      expect(createWebhookSignatureHeader({ rawBody: BODY, timestamp: NOW })).toBe(sign(NOW, BODY))
    })

    it('round-trips through verifyWebhookSignature with Date.now() by default', () => {
      const header = createWebhookSignatureHeader({ rawBody: Buffer.from(BODY), secret: 'whsec_x' })
      expect(
        verifyWebhookSignature({ rawBody: BODY, signatureHeader: header, secret: 'whsec_x' }),
      ).toBe(true)
    })

    it.each([[-1], [1.5], [Number.NaN]])('throws a RangeError for timestamp %s', (timestamp) => {
      expect(() => createWebhookSignatureHeader({ rawBody: BODY, timestamp })).toThrow(RangeError)
    })

    it('throws the tagged config error when no secret is available', () => {
      delete process.env.WORKOS_WEBHOOK_SECRET
      expect(() => createWebhookSignatureHeader({ rawBody: BODY })).toThrow(/WORKOS_WEBHOOK_SECRET/)
    })
  })
})
