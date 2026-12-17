/**
 * Tests for Xero webhook signature verification.
 *
 * @module
 */

import { createHmac } from 'node:crypto'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { verifyWebhookSignature, XERO_SIGNATURE_HEADER } from '../webhook.js'

const KEY = 'test-xero-webhook-key-0123456789abcdefABCDEF'
const BODY =
  '{"events":[{"resourceUrl":"https://api.xero.com/api.xro/2.0/Invoices/d4956132-ed94-4dd7-9eaa-aa22dfdf06f2","resourceId":"d4956132-ed94-4dd7-9eaa-aa22dfdf06f2","eventDateUtc":"2026-12-17T15:00:00.000","eventType":"UPDATE","eventCategory":"INVOICE","tenantId":"6f0d3a8e-1c2b-4d5e-8f90-a1b2c3d4e5f6","tenantType":"ORGANISATION"}],"firstEventSequence":1,"lastEventSequence":1,"entropy":"S0m3r4Nd0mt3xt"}'

/**
 * Signs a body the way Xero documents it.
 * @param body - The raw body.
 * @param key - The webhook key.
 * @returns The base64 signature.
 */
const sign = (body: string, key = KEY): string =>
  createHmac('sha256', key).update(body, 'utf8').digest('base64')

describe('verifyWebhookSignature', () => {
  const originalEnv = process.env

  beforeEach(() => {
    process.env = { ...originalEnv }
    delete process.env.XERO_WEBHOOK_KEY
  })

  afterEach(() => {
    process.env = originalEnv
  })

  it("names Xero's signature header the way Node exposes it", () => {
    expect(XERO_SIGNATURE_HEADER).toBe('x-xero-signature')
  })

  it('accepts a correctly signed string body', () => {
    expect(verifyWebhookSignature(BODY, sign(BODY), KEY)).toBe(true)
  })

  it('accepts a correctly signed Buffer body', () => {
    expect(verifyWebhookSignature(Buffer.from(BODY, 'utf8'), sign(BODY), KEY)).toBe(true)
  })

  it('accepts a correctly signed Uint8Array body', () => {
    expect(verifyWebhookSignature(new TextEncoder().encode(BODY), sign(BODY), KEY)).toBe(true)
  })

  it('reads XERO_WEBHOOK_KEY on each call when no key is passed', () => {
    process.env.XERO_WEBHOOK_KEY = KEY
    expect(verifyWebhookSignature(BODY, sign(BODY))).toBe(true)

    process.env.XERO_WEBHOOK_KEY = 'rotated-key'
    expect(verifyWebhookSignature(BODY, sign(BODY))).toBe(false)
    expect(verifyWebhookSignature(BODY, sign(BODY, 'rotated-key'))).toBe(true)
  })

  it('prefers an explicit key over XERO_WEBHOOK_KEY', () => {
    process.env.XERO_WEBHOOK_KEY = 'other-key'
    expect(verifyWebhookSignature(BODY, sign(BODY), KEY)).toBe(true)
  })

  it('rejects a signature made with another key', () => {
    expect(verifyWebhookSignature(BODY, sign(BODY, 'attacker-key'), KEY)).toBe(false)
  })

  it('rejects a tampered body', () => {
    expect(verifyWebhookSignature(BODY.replace('UPDATE', 'CREATE'), sign(BODY), KEY)).toBe(false)
  })

  it('rejects a body that was parsed and re-serialized with different bytes', () => {
    const reserialized = JSON.stringify(JSON.parse(BODY), null, 2)
    expect(verifyWebhookSignature(reserialized, sign(BODY), KEY)).toBe(false)
  })

  it.each([
    ['a missing header', undefined],
    ['an empty header', ''],
    ['a repeated header', [sign(BODY), sign(BODY)]],
    ['a hex digest', createHmac('sha256', KEY).update(BODY).digest('hex')],
    ['a truncated signature', sign(BODY).slice(0, 20)],
    ['a signature with a prefix', `sha256=${sign(BODY)}`],
    ['base64 of the wrong length', Buffer.alloc(16).toString('base64')],
  ])('returns false for %s', (_label, header) => {
    expect(verifyWebhookSignature(BODY, header, KEY)).toBe(false)
  })

  it('throws the tagged config-missing error when no key is configured', () => {
    let error: unknown
    try {
      verifyWebhookSignature(BODY, sign(BODY))
    } catch (caught) {
      error = caught
    }

    expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
    expect((error as Error).message).toMatch(/XERO_WEBHOOK_KEY/)
  })

  it('throws a TypeError naming the fix for a parsed body', () => {
    expect(() =>
      verifyWebhookSignature(JSON.parse(BODY) as unknown as string, sign(BODY), KEY),
    ).toThrow(/rawBody must be the raw request body .*express\.raw/)
  })
})
