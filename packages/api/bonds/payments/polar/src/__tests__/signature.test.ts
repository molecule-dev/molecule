/**
 * Tests for the Polar webhook signature primitives.
 *
 * Expected signatures are computed here with `node:crypto` directly — never
 * with the module's own `computeWebhookSignature` — so a mistake in the signed
 * content or the key derivation cannot cancel itself out. One case uses the
 * vector published with the Standard Webhooks specification.
 *
 * @module
 */

import { createHmac } from 'node:crypto'

import { describe, expect, it } from 'vitest'

import {
  computeWebhookSignature,
  DEFAULT_SIGNATURE_TOLERANCE_SECONDS,
  parseSignatureHeader,
  POLAR_WEBHOOK_ID_HEADER,
  POLAR_WEBHOOK_SECRET_PREFIX,
  POLAR_WEBHOOK_SIGNATURE_HEADER,
  POLAR_WEBHOOK_TIMESTAMP_HEADER,
  resolveSigningKeys,
  verifyWebhookSignature,
} from '../signature.js'

const ID = 'evt_0f1e2d3c'
const BODY = '{"type":"subscription.updated","data":{"id":"sub_1"}}'
const NOW_SECONDS = 1_800_000_000
const NOW = NOW_SECONDS * 1000
const TIMESTAMP = String(NOW_SECONDS)

/** A Standard Webhooks secret: `whsec_` + base64 of 24 random-looking bytes. */
const KEY_BYTES = Buffer.from('0123456789abcdefghijklmn', 'utf8')
const STANDARD_SECRET = `whsec_${KEY_BYTES.toString('base64')}`

/** A pre-September-2026 Polar secret: not base64, used as raw UTF-8 bytes. */
const LEGACY_SECRET = 'polar_whs_legacy-secret!value'

/** Signs the way Polar does, independently of the module under test. */
const sign = (key: Buffer, id: string, timestamp: string, body: string | Buffer): string =>
  `v1,${createHmac('sha256', key)
    .update(Buffer.concat([Buffer.from(`${id}.${timestamp}.`), Buffer.from(body)]))
    .digest('base64')}`

describe('header and secret constants', () => {
  it('names the three Standard Webhooks headers in lower case', () => {
    expect(POLAR_WEBHOOK_ID_HEADER).toBe('webhook-id')
    expect(POLAR_WEBHOOK_TIMESTAMP_HEADER).toBe('webhook-timestamp')
    expect(POLAR_WEBHOOK_SIGNATURE_HEADER).toBe('webhook-signature')
  })

  it('uses the whsec_ prefix and a 5 minute replay window', () => {
    expect(POLAR_WEBHOOK_SECRET_PREFIX).toBe('whsec_')
    expect(DEFAULT_SIGNATURE_TOLERANCE_SECONDS).toBe(300)
  })
})

describe('resolveSigningKeys', () => {
  it('offers the base64-decoded key first, then the raw UTF-8 bytes, for a whsec_ secret', () => {
    const keys = resolveSigningKeys(STANDARD_SECRET)

    expect(keys).toHaveLength(2)
    expect(keys[0]?.equals(KEY_BYTES)).toBe(true)
    expect(keys[1]?.equals(Buffer.from(STANDARD_SECRET, 'utf8'))).toBe(true)
  })

  it('treats the whsec_ prefix as optional on a base64 secret', () => {
    const keys = resolveSigningKeys(KEY_BYTES.toString('base64'))

    expect(keys).toHaveLength(2)
    expect(keys[0]?.equals(KEY_BYTES)).toBe(true)
  })

  it('offers only the raw UTF-8 bytes when the secret is not base64', () => {
    const keys = resolveSigningKeys(LEGACY_SECRET)

    expect(keys).toHaveLength(1)
    expect(keys[0]?.equals(Buffer.from(LEGACY_SECRET, 'utf8'))).toBe(true)
  })

  it('does not base64-decode a whsec_ secret whose remainder is not base64', () => {
    const secret = 'whsec_not*base64'
    const keys = resolveSigningKeys(secret)

    expect(keys).toHaveLength(1)
    expect(keys[0]?.equals(Buffer.from(secret, 'utf8'))).toBe(true)
  })

  it('offers only the raw bytes for a bare prefix', () => {
    const keys = resolveSigningKeys('whsec_')

    expect(keys).toHaveLength(1)
    expect(keys[0]?.toString('utf8')).toBe('whsec_')
  })

  it('offers no key at all for an empty secret', () => {
    expect(resolveSigningKeys('')).toEqual([])
  })
})

describe('parseSignatureHeader', () => {
  const digest = createHmac('sha256', 'k').update('x').digest()

  it('decodes a single v1 signature', () => {
    const parsed = parseSignatureHeader(`v1,${digest.toString('base64')}`)

    expect(parsed).toHaveLength(1)
    expect(parsed[0]?.equals(digest)).toBe(true)
  })

  it('decodes every space-separated v1 signature (secret rotation)', () => {
    const other = createHmac('sha256', 'k2').update('x').digest()
    const parsed = parseSignatureHeader(
      `  v1,${digest.toString('base64')}   v1,${other.toString('base64')} `,
    )

    expect(parsed).toHaveLength(2)
    expect(parsed[1]?.equals(other)).toBe(true)
  })

  it('drops signatures of another version', () => {
    expect(parseSignatureHeader(`v2,${digest.toString('base64')}`)).toEqual([])
    expect(parseSignatureHeader(`v1a,${digest.toString('base64')}`)).toEqual([])
  })

  it('drops malformed entries', () => {
    expect(parseSignatureHeader('')).toEqual([])
    expect(parseSignatureHeader('v1')).toEqual([])
    expect(parseSignatureHeader('v1,')).toEqual([])
    expect(parseSignatureHeader(`,${digest.toString('base64')}`)).toEqual([])
    expect(parseSignatureHeader('v1,not*base64*at*all')).toEqual([])
  })

  it('drops a signature that is not 32 bytes long', () => {
    expect(parseSignatureHeader(`v1,${Buffer.from('short').toString('base64')}`)).toEqual([])
    expect(parseSignatureHeader(`v1,${Buffer.alloc(64, 1).toString('base64')}`)).toEqual([])
  })

  it('keeps the valid signature beside an invalid one', () => {
    const parsed = parseSignatureHeader(`v2,AAAA v1,${digest.toString('base64')} garbage`)

    expect(parsed).toHaveLength(1)
    expect(parsed[0]?.equals(digest)).toBe(true)
  })
})

describe('computeWebhookSignature', () => {
  it('signs `${id}.${timestamp}.${rawBody}` with HMAC-SHA256', () => {
    const expected = createHmac('sha256', KEY_BYTES).update(`${ID}.${TIMESTAMP}.${BODY}`).digest()

    expect(computeWebhookSignature(KEY_BYTES, ID, TIMESTAMP, BODY).equals(expected)).toBe(true)
  })

  it('gives the same digest for a string body and the same bytes as a Buffer', () => {
    const fromString = computeWebhookSignature(KEY_BYTES, ID, TIMESTAMP, BODY)
    const fromBuffer = computeWebhookSignature(KEY_BYTES, ID, TIMESTAMP, Buffer.from(BODY))

    expect(fromString.equals(fromBuffer)).toBe(true)
    expect(fromString).toHaveLength(32)
  })

  it('reproduces the vector published with the Standard Webhooks specification', () => {
    const key = Buffer.from('MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw', 'base64')
    const digest = computeWebhookSignature(
      key,
      'msg_p5jXN8AQM9LWM0D4loKWxJek',
      '1614265330',
      '{"test": 2432232314}',
    )

    expect(digest.toString('base64')).toBe('g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=')
  })
})

describe('verifyWebhookSignature', () => {
  it('accepts the Standard Webhooks published vector with its whsec_ secret', () => {
    expect(
      verifyWebhookSignature({
        rawBody: '{"test": 2432232314}',
        id: 'msg_p5jXN8AQM9LWM0D4loKWxJek',
        timestamp: '1614265330',
        signature: 'v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=',
        secret: 'whsec_' + 'MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw',
        now: 1614265330 * 1000,
      }),
    ).toBe(true)
  })

  it('accepts a signature made with the base64-decoded key (Standard Webhooks scheme)', () => {
    expect(
      verifyWebhookSignature({
        rawBody: BODY,
        id: ID,
        timestamp: TIMESTAMP,
        signature: sign(KEY_BYTES, ID, TIMESTAMP, BODY),
        secret: STANDARD_SECRET,
        now: NOW,
      }),
    ).toBe(true)
  })

  it('accepts the same signature when the secret is configured without its whsec_ prefix', () => {
    expect(
      verifyWebhookSignature({
        rawBody: BODY,
        id: ID,
        timestamp: TIMESTAMP,
        signature: sign(KEY_BYTES, ID, TIMESTAMP, BODY),
        secret: KEY_BYTES.toString('base64'),
        now: NOW,
      }),
    ).toBe(true)
  })

  it('accepts a signature made with the raw UTF-8 bytes of a whsec_ secret (Polar’s original scheme)', () => {
    const rawKey = Buffer.from(STANDARD_SECRET, 'utf8')

    expect(
      verifyWebhookSignature({
        rawBody: BODY,
        id: ID,
        timestamp: TIMESTAMP,
        signature: sign(rawKey, ID, TIMESTAMP, BODY),
        secret: STANDARD_SECRET,
        now: NOW,
      }),
    ).toBe(true)
  })

  it('accepts a signature made with a non-base64 legacy secret', () => {
    expect(
      verifyWebhookSignature({
        rawBody: BODY,
        id: ID,
        timestamp: TIMESTAMP,
        signature: sign(Buffer.from(LEGACY_SECRET, 'utf8'), ID, TIMESTAMP, BODY),
        secret: LEGACY_SECRET,
        now: NOW,
      }),
    ).toBe(true)
  })

  it('accepts a Buffer body', () => {
    expect(
      verifyWebhookSignature({
        rawBody: Buffer.from(BODY),
        id: ID,
        timestamp: TIMESTAMP,
        signature: sign(KEY_BYTES, ID, TIMESTAMP, BODY),
        secret: STANDARD_SECRET,
        now: NOW,
      }),
    ).toBe(true)
  })

  it('accepts when any one of several signatures matches (secret rotation)', () => {
    const stale = sign(Buffer.from('an-old-rotated-key'), ID, TIMESTAMP, BODY)

    expect(
      verifyWebhookSignature({
        rawBody: BODY,
        id: ID,
        timestamp: TIMESTAMP,
        signature: `${stale} ${sign(KEY_BYTES, ID, TIMESTAMP, BODY)}`,
        secret: STANDARD_SECRET,
        now: NOW,
      }),
    ).toBe(true)
  })

  it('rejects a signature made with a different secret', () => {
    expect(
      verifyWebhookSignature({
        rawBody: BODY,
        id: ID,
        timestamp: TIMESTAMP,
        signature: sign(Buffer.from('some-other-secret'), ID, TIMESTAMP, BODY),
        secret: STANDARD_SECRET,
        now: NOW,
      }),
    ).toBe(false)
  })

  it('rejects a body that differs by one byte from the signed one', () => {
    expect(
      verifyWebhookSignature({
        rawBody: BODY.replace('sub_1', 'sub_2'),
        id: ID,
        timestamp: TIMESTAMP,
        signature: sign(KEY_BYTES, ID, TIMESTAMP, BODY),
        secret: STANDARD_SECRET,
        now: NOW,
      }),
    ).toBe(false)
  })

  it('rejects a re-serialized body even though it parses to the same JSON', () => {
    const spaced = '{"type": "subscription.updated", "data": {"id": "sub_1"}}'
    expect(JSON.parse(spaced)).toEqual(JSON.parse(BODY))

    expect(
      verifyWebhookSignature({
        rawBody: JSON.stringify(JSON.parse(spaced)),
        id: ID,
        timestamp: TIMESTAMP,
        signature: sign(KEY_BYTES, ID, TIMESTAMP, spaced),
        secret: STANDARD_SECRET,
        now: NOW,
      }),
    ).toBe(false)
  })

  it('rejects when the webhook-id differs from the signed one', () => {
    expect(
      verifyWebhookSignature({
        rawBody: BODY,
        id: 'evt_another',
        timestamp: TIMESTAMP,
        signature: sign(KEY_BYTES, ID, TIMESTAMP, BODY),
        secret: STANDARD_SECRET,
        now: NOW,
      }),
    ).toBe(false)
  })

  it('rejects when the timestamp differs from the signed one', () => {
    expect(
      verifyWebhookSignature({
        rawBody: BODY,
        id: ID,
        timestamp: String(NOW_SECONDS + 1),
        signature: sign(KEY_BYTES, ID, TIMESTAMP, BODY),
        secret: STANDARD_SECRET,
        now: NOW,
      }),
    ).toBe(false)
  })

  it('rejects an authentic signature older than the replay window', () => {
    const old = String(NOW_SECONDS - 301)

    expect(
      verifyWebhookSignature({
        rawBody: BODY,
        id: ID,
        timestamp: old,
        signature: sign(KEY_BYTES, ID, old, BODY),
        secret: STANDARD_SECRET,
        now: NOW,
      }),
    ).toBe(false)
  })

  it('rejects an authentic signature dated further in the future than the window', () => {
    const future = String(NOW_SECONDS + 301)

    expect(
      verifyWebhookSignature({
        rawBody: BODY,
        id: ID,
        timestamp: future,
        signature: sign(KEY_BYTES, ID, future, BODY),
        secret: STANDARD_SECRET,
        now: NOW,
      }),
    ).toBe(false)
  })

  it('accepts an authentic signature exactly at the edge of the window', () => {
    const edge = String(NOW_SECONDS - 300)

    expect(
      verifyWebhookSignature({
        rawBody: BODY,
        id: ID,
        timestamp: edge,
        signature: sign(KEY_BYTES, ID, edge, BODY),
        secret: STANDARD_SECRET,
        now: NOW,
      }),
    ).toBe(true)
  })

  it('honours a custom tolerance', () => {
    const old = String(NOW_SECONDS - 60)
    const input = {
      rawBody: BODY,
      id: ID,
      timestamp: old,
      signature: sign(KEY_BYTES, ID, old, BODY),
      secret: STANDARD_SECRET,
      now: NOW,
    }

    expect(verifyWebhookSignature({ ...input, toleranceSeconds: 30 })).toBe(false)
    expect(verifyWebhookSignature({ ...input, toleranceSeconds: 90 })).toBe(true)
  })

  it('defaults `now` to the current time', () => {
    const current = String(Math.floor(Date.now() / 1000))

    expect(
      verifyWebhookSignature({
        rawBody: BODY,
        id: ID,
        timestamp: current,
        signature: sign(KEY_BYTES, ID, current, BODY),
        secret: STANDARD_SECRET,
      }),
    ).toBe(true)
  })

  it('rejects a timestamp that is not whole seconds, even when it was signed as sent', () => {
    for (const timestamp of ['', 'abc', '1800000000.5', '-1800000000', '1e9', ' 1800000000']) {
      expect(
        verifyWebhookSignature({
          rawBody: BODY,
          id: ID,
          timestamp,
          signature: sign(KEY_BYTES, ID, timestamp, BODY),
          secret: STANDARD_SECRET,
          now: NOW,
        }),
      ).toBe(false)
    }
  })

  it('rejects an empty webhook-id, even when it was signed as sent', () => {
    expect(
      verifyWebhookSignature({
        rawBody: BODY,
        id: '',
        timestamp: TIMESTAMP,
        signature: sign(KEY_BYTES, '', TIMESTAMP, BODY),
        secret: STANDARD_SECRET,
        now: NOW,
      }),
    ).toBe(false)
  })

  it('rejects an empty secret, even against a signature made with an empty key', () => {
    expect(
      verifyWebhookSignature({
        rawBody: BODY,
        id: ID,
        timestamp: TIMESTAMP,
        signature: sign(Buffer.alloc(0), ID, TIMESTAMP, BODY),
        secret: '',
        now: NOW,
      }),
    ).toBe(false)
  })

  it('rejects a header with no well-formed v1 signature without throwing', () => {
    for (const signature of ['', 'garbage', 'v1,', 'v1,AAAA', 'v2,AAAA']) {
      expect(
        verifyWebhookSignature({
          rawBody: BODY,
          id: ID,
          timestamp: TIMESTAMP,
          signature,
          secret: STANDARD_SECRET,
          now: NOW,
        }),
      ).toBe(false)
    }
  })

  it('rejects the hex encoding of a correct digest (the header is base64)', () => {
    const hex = createHmac('sha256', KEY_BYTES).update(`${ID}.${TIMESTAMP}.${BODY}`).digest('hex')

    expect(
      verifyWebhookSignature({
        rawBody: BODY,
        id: ID,
        timestamp: TIMESTAMP,
        signature: `v1,${hex}`,
        secret: STANDARD_SECRET,
        now: NOW,
      }),
    ).toBe(false)
  })
})
