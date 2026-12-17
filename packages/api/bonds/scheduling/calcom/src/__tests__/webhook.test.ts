/**
 * Tests for Cal.com webhook signature verification.
 *
 * @module
 */

import { createHmac } from 'node:crypto'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { CALCOM_SIGNATURE_HEADER, verifyWebhookSignature } from '../index.js'

const SECRET = 'a-long-random-string-you-chose'
const RAW_BODY =
  '{"triggerEvent":"BOOKING_CREATED","createdAt":"2026-12-17T15:00:00.000Z","payload":{"uid":"bk_7Yt2s9QfZx"}}'

/**
 * Signs a body the way Cal.com does: hex HMAC-SHA256 of the raw body.
 * @param body - The raw body.
 * @param secret - The webhook secret.
 * @returns The `X-Cal-Signature-256` value.
 */
const sign = (body: string | Buffer, secret = SECRET): string =>
  createHmac('sha256', secret).update(body).digest('hex')

describe('verifyWebhookSignature', () => {
  const originalEnv = process.env

  beforeEach(() => {
    process.env = { ...originalEnv }
    process.env.CALCOM_WEBHOOK_SECRET = SECRET
  })

  afterEach(() => {
    process.env = originalEnv
  })

  it('names the header as Node exposes it', () => {
    expect(CALCOM_SIGNATURE_HEADER).toBe('x-cal-signature-256')
  })

  it('accepts an authentic signature over a string body', () => {
    expect(verifyWebhookSignature(RAW_BODY, sign(RAW_BODY))).toBe(true)
  })

  it('accepts an authentic signature over a Buffer body', () => {
    const body = Buffer.from(RAW_BODY, 'utf8')
    expect(verifyWebhookSignature(body, sign(body))).toBe(true)
  })

  it('accepts an upper-case hex signature', () => {
    expect(verifyWebhookSignature(RAW_BODY, sign(RAW_BODY).toUpperCase())).toBe(true)
  })

  it('signs the exact bytes: multi-byte UTF-8 bodies verify', () => {
    const body = '{"payload":{"title":"Café — réunion"}}'
    expect(verifyWebhookSignature(body, sign(body))).toBe(true)
  })

  it('prefers the explicit secret over CALCOM_WEBHOOK_SECRET', () => {
    expect(verifyWebhookSignature(RAW_BODY, sign(RAW_BODY, 'other-secret'), 'other-secret')).toBe(
      true,
    )
    expect(verifyWebhookSignature(RAW_BODY, sign(RAW_BODY), 'other-secret')).toBe(false)
  })

  it('reads CALCOM_WEBHOOK_SECRET on each call', () => {
    process.env.CALCOM_WEBHOOK_SECRET = 'rotated'
    expect(verifyWebhookSignature(RAW_BODY, sign(RAW_BODY, 'rotated'))).toBe(true)
  })

  it('rejects a body that was changed after signing', () => {
    expect(verifyWebhookSignature(`${RAW_BODY} `, sign(RAW_BODY))).toBe(false)
  })

  it('rejects a re-serialized body (the parsed-and-stringified bytes differ)', () => {
    const pretty = JSON.stringify(JSON.parse(RAW_BODY), null, 2)
    expect(verifyWebhookSignature(pretty, sign(RAW_BODY))).toBe(false)
  })

  it('rejects a signature made with another secret', () => {
    expect(verifyWebhookSignature(RAW_BODY, sign(RAW_BODY, 'attacker'))).toBe(false)
  })

  it.each([
    ['a missing header', undefined],
    ['an empty header', ''],
    ["Cal.com's no-secret marker", 'no-secret-provided'],
    ['a repeated header', [sign(RAW_BODY), sign(RAW_BODY)]],
    ['a truncated digest', sign(RAW_BODY).slice(0, 63)],
    ['a non-hex digest', 'z'.repeat(64)],
    ['a prefixed digest', `sha256=${sign(RAW_BODY)}`],
    ['a base64 digest', createHmac('sha256', SECRET).update(RAW_BODY).digest('base64')],
  ])('returns false (never throws) for %s', (_label, header) => {
    expect(verifyWebhookSignature(RAW_BODY, header)).toBe(false)
  })

  it('throws the tagged config-missing error when no secret is configured', () => {
    delete process.env.CALCOM_WEBHOOK_SECRET

    let thrown: unknown
    try {
      verifyWebhookSignature(RAW_BODY, sign(RAW_BODY))
    } catch (error) {
      thrown = error
    }

    expect(thrown).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
    expect((thrown as Error).message).toContain('CALCOM_WEBHOOK_SECRET')
  })

  it('throws a TypeError naming the fix for a parsed body', () => {
    const parsed = JSON.parse(RAW_BODY) as unknown as string
    expect(() => verifyWebhookSignature(parsed, sign(RAW_BODY))).toThrow(
      /rawBody must be the raw request body.*express\.raw/,
    )
  })
})
