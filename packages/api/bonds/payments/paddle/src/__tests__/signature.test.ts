/**
 * Tests for Paddle webhook signature verification.
 *
 * @module
 */

import { createHmac } from 'node:crypto'

import { describe, expect, it } from 'vitest'

import {
  computeWebhookSignature,
  constantTimeEquals,
  DEFAULT_SIGNATURE_TOLERANCE_SECONDS,
  PADDLE_SIGNATURE_HEADER,
  parseSignatureHeader,
  verifyWebhookSignature,
} from '../signature.js'

const SECRET = 'pdl_ntfset_test_secret'
const TIMESTAMP = '1700000000'
const BODY = '{"event_id":"evt_1"}'
const NOW = Number(TIMESTAMP) * 1000

// Computed independently of this package with
// `openssl dgst -sha256 -hmac pdl_ntfset_test_secret` over `1700000000:{"event_id":"evt_1"}`.
const KNOWN_SIGNATURE = '3ca149782497b5c91447ffbb6950f9398efb95a8ebe4229fb05e9181780d61c2'

// Signs a body the way Paddle does, without going through the code under test.
const sign = (body: string, timestamp: string = TIMESTAMP, secret: string = SECRET): string =>
  createHmac('sha256', secret).update(`${timestamp}:${body}`).digest('hex')

const header = (signature: string, timestamp: string = TIMESTAMP): string =>
  `ts=${timestamp};h1=${signature}`

describe('constants', () => {
  it('names the lower-case header and a five-minute default window', () => {
    expect(PADDLE_SIGNATURE_HEADER).toBe('paddle-signature')
    expect(DEFAULT_SIGNATURE_TOLERANCE_SECONDS).toBe(300)
  })
})

describe('constantTimeEquals', () => {
  it('is true only for identical strings', () => {
    expect(constantTimeEquals('abc', 'abc')).toBe(true)
    expect(constantTimeEquals('abc', 'abd')).toBe(false)
    expect(constantTimeEquals('abc', 'ABC')).toBe(false)
  })

  it('does not throw on a length mismatch', () => {
    expect(constantTimeEquals('abc', 'abcdef')).toBe(false)
    expect(constantTimeEquals('', 'a')).toBe(false)
  })
})

describe('parseSignatureHeader', () => {
  it('parses ts and h1', () => {
    expect(parseSignatureHeader('ts=1700000000;h1=abc')).toEqual({
      timestamp: '1700000000',
      signatures: ['abc'],
    })
  })

  it('collects every h1 (secret rotation)', () => {
    expect(parseSignatureHeader('ts=1;h1=old;h1=new')).toEqual({
      timestamp: '1',
      signatures: ['old', 'new'],
    })
  })

  it('tolerates whitespace, any order and unknown parts', () => {
    expect(parseSignatureHeader(' h1=abc ; v=2 ; ts = 5 ')).toEqual({
      timestamp: '5',
      signatures: ['abc'],
    })
  })

  it('returns null without a ts', () => {
    expect(parseSignatureHeader('h1=abc')).toBeNull()
  })

  it('returns null without an h1', () => {
    expect(parseSignatureHeader('ts=1700000000')).toBeNull()
    expect(parseSignatureHeader('ts=1700000000;h1=')).toBeNull()
  })

  it('returns null for two timestamps', () => {
    expect(parseSignatureHeader('ts=1;ts=2;h1=abc')).toBeNull()
  })

  it('returns null for garbage', () => {
    expect(parseSignatureHeader('')).toBeNull()
    expect(parseSignatureHeader('not a signature')).toBeNull()
    expect(parseSignatureHeader('=;=')).toBeNull()
    // The Stripe / RevenueCat separator is not Paddle's.
    expect(parseSignatureHeader('ts=1,h1=abc')).toBeNull()
  })
})

describe('computeWebhookSignature', () => {
  it('matches a digest computed outside this package', () => {
    expect(computeWebhookSignature(BODY, TIMESTAMP, SECRET)).toBe(KNOWN_SIGNATURE)
  })

  it('gives the same digest for a string and for its bytes', () => {
    expect(computeWebhookSignature(Buffer.from(BODY, 'utf8'), TIMESTAMP, SECRET)).toBe(
      KNOWN_SIGNATURE,
    )
  })

  it('signs multi-byte bodies as UTF-8', () => {
    // Two-, three- and four-byte UTF-8 sequences, built from code points.
    const body = JSON.stringify({ name: String.fromCodePoint(0xeb, 0x65e5, 0x672c, 0x1f600) })
    expect(Buffer.byteLength(body, 'utf8')).toBeGreaterThan(body.length)
    expect(computeWebhookSignature(body, TIMESTAMP, SECRET)).toBe(sign(body))
  })
})

describe('verifyWebhookSignature', () => {
  it('accepts an authentic signature inside the window', () => {
    expect(verifyWebhookSignature(BODY, header(KNOWN_SIGNATURE), SECRET, 300, NOW)).toBe(true)
  })

  it('accepts a Buffer body', () => {
    expect(verifyWebhookSignature(Buffer.from(BODY), header(sign(BODY)), SECRET, 300, NOW)).toBe(
      true,
    )
  })

  it('accepts when any one of several h1 digests matches', () => {
    const rotated = `ts=${TIMESTAMP};h1=${sign(BODY, TIMESTAMP, 'old-secret')};h1=${sign(BODY)}`
    expect(verifyWebhookSignature(BODY, rotated, SECRET, 300, NOW)).toBe(true)

    const reversed = `ts=${TIMESTAMP};h1=${sign(BODY)};h1=${sign(BODY, TIMESTAMP, 'old-secret')}`
    expect(verifyWebhookSignature(BODY, reversed, SECRET, 300, NOW)).toBe(true)
  })

  it('rejects a body that was changed after signing', () => {
    const tampered = '{"event_id":"evt_2"}'
    expect(verifyWebhookSignature(tampered, header(sign(BODY)), SECRET, 300, NOW)).toBe(false)
  })

  it('rejects a re-serialized body (the bytes differ)', () => {
    const pretty = JSON.stringify(JSON.parse(BODY), null, 2)
    expect(verifyWebhookSignature(pretty, header(sign(BODY)), SECRET, 300, NOW)).toBe(false)
  })

  it('rejects a signature made with another secret', () => {
    const forged = header(sign(BODY, TIMESTAMP, 'attacker-secret'))
    expect(verifyWebhookSignature(BODY, forged, SECRET, 300, NOW)).toBe(false)
  })

  it('rejects a timestamp that was changed after signing', () => {
    const moved = header(sign(BODY), String(Number(TIMESTAMP) + 1))
    expect(verifyWebhookSignature(BODY, moved, SECRET, 300, NOW)).toBe(false)
  })

  it('rejects an authentic signature older than the window (replay)', () => {
    const later = NOW + 301 * 1000
    expect(verifyWebhookSignature(BODY, header(sign(BODY)), SECRET, 300, later)).toBe(false)
  })

  it('accepts exactly at the edge of the window', () => {
    const edge = NOW + 300 * 1000
    expect(verifyWebhookSignature(BODY, header(sign(BODY)), SECRET, 300, edge)).toBe(true)
  })

  it('rejects an authentic signature from too far in the future', () => {
    const earlier = NOW - 301 * 1000
    expect(verifyWebhookSignature(BODY, header(sign(BODY)), SECRET, 300, earlier)).toBe(false)
  })

  it('honors a custom tolerance', () => {
    const later = NOW + 10 * 1000
    expect(verifyWebhookSignature(BODY, header(sign(BODY)), SECRET, 5, later)).toBe(false)
    expect(verifyWebhookSignature(BODY, header(sign(BODY)), SECRET, 15, later)).toBe(true)
  })

  it('uses the default tolerance and the current time when omitted', () => {
    const timestamp = String(Math.floor(Date.now() / 1000))
    expect(verifyWebhookSignature(BODY, header(sign(BODY, timestamp), timestamp), SECRET)).toBe(
      true,
    )

    // The fixed 2023 timestamp is far outside the default window.
    expect(verifyWebhookSignature(BODY, header(sign(BODY)), SECRET)).toBe(false)
  })

  it('rejects a timestamp that is not plain digits, even when correctly signed', () => {
    for (const timestamp of ['1e9', '0x10', '-5', '1700000000.5', 'abc']) {
      const signed = header(sign(BODY, timestamp), timestamp)
      expect(verifyWebhookSignature(BODY, signed, SECRET, Number.MAX_SAFE_INTEGER, NOW)).toBe(false)
    }
  })

  it('rejects a malformed header without throwing', () => {
    expect(verifyWebhookSignature(BODY, '', SECRET, 300, NOW)).toBe(false)
    expect(verifyWebhookSignature(BODY, 'garbage', SECRET, 300, NOW)).toBe(false)
    expect(verifyWebhookSignature(BODY, `ts=${TIMESTAMP}`, SECRET, 300, NOW)).toBe(false)
    expect(verifyWebhookSignature(BODY, `h1=${sign(BODY)}`, SECRET, 300, NOW)).toBe(false)
  })

  it('rejects everything when the secret is empty', () => {
    const signedWithEmptyKey = header(sign(BODY, TIMESTAMP, ''))
    expect(verifyWebhookSignature(BODY, signedWithEmptyKey, '', 300, NOW)).toBe(false)
  })

  it('rejects an upper-cased digest', () => {
    const upper = header(sign(BODY).toUpperCase())
    expect(verifyWebhookSignature(BODY, upper, SECRET, 300, NOW)).toBe(false)
  })
})
