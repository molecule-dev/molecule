/**
 * Tests for Calendly webhook signature verification.
 *
 * @module
 */

import { createHmac } from 'node:crypto'

import { describe, expect, it } from 'vitest'

import {
  CALENDLY_SIGNATURE_HEADER,
  CALENDLY_WEBHOOK_TOLERANCE_SECONDS,
  verifyWebhookSignature,
} from '../index.js'
import { NOW, useCalendlyTestEnv } from './helpers.js'

const KEY = 'a-long-random-string-you-chose'
const BODY = '{"event":"invitee.created","payload":{"name":"Zoë Ñúñez","score":1.50}}'
const NOW_SECONDS = Math.floor(Date.parse(NOW) / 1000)

/**
 * Signs a body the way Calendly does.
 * @param body - The raw body.
 * @param timestamp - The unix timestamp (seconds).
 * @param key - The signing key.
 * @returns The `Calendly-Webhook-Signature` header value.
 */
const sign = (body: string, timestamp = NOW_SECONDS, key = KEY): string =>
  `t=${timestamp},v1=${createHmac('sha256', key).update(`${timestamp}.${body}`).digest('hex')}`

describe('verifyWebhookSignature', () => {
  useCalendlyTestEnv()

  it('accepts a signature made with the signing key over "<t>." + the raw body', () => {
    expect(verifyWebhookSignature(BODY, sign(BODY), KEY)).toBe(true)
    expect(CALENDLY_SIGNATURE_HEADER).toBe('calendly-webhook-signature')
  })

  it('reads CALENDLY_WEBHOOK_SIGNING_KEY on each call when no key is passed', () => {
    process.env.CALENDLY_WEBHOOK_SIGNING_KEY = KEY
    expect(verifyWebhookSignature(BODY, sign(BODY))).toBe(true)

    process.env.CALENDLY_WEBHOOK_SIGNING_KEY = 'rotated-key'
    expect(verifyWebhookSignature(BODY, sign(BODY))).toBe(false)
    expect(verifyWebhookSignature(BODY, sign(BODY, NOW_SECONDS, 'rotated-key'))).toBe(true)
  })

  it('accepts the raw body as a Buffer (non-ASCII bytes included)', () => {
    expect(verifyWebhookSignature(Buffer.from(BODY, 'utf8'), sign(BODY), KEY)).toBe(true)
  })

  it('accepts spaces around the header parts and any matching v1 among several', () => {
    const valid = sign(BODY).split(',')[1] ?? ''
    expect(
      verifyWebhookSignature(BODY, ` t=${NOW_SECONDS} , v1=${'0'.repeat(64)}, ${valid}`, KEY),
    ).toBe(true)
  })

  it('refuses a tampered or re-serialized body', () => {
    const header = sign(BODY)
    expect(verifyWebhookSignature(BODY.replace('1.50', '1.5'), header, KEY)).toBe(false)
    expect(verifyWebhookSignature(JSON.stringify(JSON.parse(BODY)), header, KEY)).toBe(false)
  })

  it('refuses a signature made with another key', () => {
    expect(verifyWebhookSignature(BODY, sign(BODY, NOW_SECONDS, 'another-key'), KEY)).toBe(false)
  })

  it('refuses a valid signature whose timestamp was swapped', () => {
    const [, v1] = sign(BODY, NOW_SECONDS - 10).split(',')
    expect(verifyWebhookSignature(BODY, `t=${NOW_SECONDS},${v1}`, KEY)).toBe(false)
  })

  it(`accepts timestamps up to ${CALENDLY_WEBHOOK_TOLERANCE_SECONDS} s away and refuses older or later ones`, () => {
    const tolerance = CALENDLY_WEBHOOK_TOLERANCE_SECONDS
    expect(verifyWebhookSignature(BODY, sign(BODY, NOW_SECONDS - tolerance), KEY)).toBe(true)
    expect(verifyWebhookSignature(BODY, sign(BODY, NOW_SECONDS + tolerance), KEY)).toBe(true)
    expect(verifyWebhookSignature(BODY, sign(BODY, NOW_SECONDS - tolerance - 1), KEY)).toBe(false)
    expect(verifyWebhookSignature(BODY, sign(BODY, NOW_SECONDS + tolerance + 1), KEY)).toBe(false)
  })

  it('takes a custom replay window', () => {
    const header = sign(BODY, NOW_SECONDS - 600)
    expect(verifyWebhookSignature(BODY, header, KEY)).toBe(false)
    expect(verifyWebhookSignature(BODY, header, KEY, { toleranceSeconds: 900 })).toBe(true)
  })

  it.each([
    ['a missing header', undefined],
    ['a repeated header', [sign(BODY), sign(BODY)]],
    ['an empty header', ''],
    ['no v1', `t=${NOW_SECONDS}`],
    ['no t', `v1=${'a'.repeat(64)}`],
    ['two timestamps', `t=${NOW_SECONDS},t=${NOW_SECONDS},v1=${'a'.repeat(64)}`],
    ['a non-numeric timestamp', `t=now,v1=${'a'.repeat(64)}`],
    ['a short signature', `t=${NOW_SECONDS},v1=abc`],
    ['a non-hex signature', `t=${NOW_SECONDS},v1=${'z'.repeat(64)}`],
    ['a piece without =', `t=${NOW_SECONDS},garbage`],
  ])('returns false for %s', (_label, header) => {
    expect(verifyWebhookSignature(BODY, header, KEY)).toBe(false)
  })

  it('throws the tagged config-missing error when no signing key is configured', () => {
    expect(() => verifyWebhookSignature(BODY, sign(BODY))).toThrow(/CALENDLY_WEBHOOK_SIGNING_KEY/)
    try {
      verifyWebhookSignature(BODY, sign(BODY))
    } catch (error) {
      expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
    }
  })

  it('throws a TypeError for a parsed body', () => {
    expect(() =>
      verifyWebhookSignature(JSON.parse(BODY) as unknown as string, sign(BODY), KEY),
    ).toThrow(
      new TypeError(
        'verifyWebhookSignature rawBody must be the raw request body (string or Buffer), not a ' +
          "parsed object — capture it with express.raw({ type: 'application/json' })",
      ),
    )
  })

  it.each([0, -5, Number.NaN, Number.POSITIVE_INFINITY])(
    'throws a TypeError for a tolerance of %s',
    (tolerance) => {
      expect(() =>
        verifyWebhookSignature(BODY, sign(BODY), KEY, { toleranceSeconds: tolerance }),
      ).toThrow(TypeError)
    },
  )
})
