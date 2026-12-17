/**
 * Tests for QuickBooks webhook signature verification.
 *
 * @module
 */

import { createHmac } from 'node:crypto'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { QUICKBOOKS_SIGNATURE_HEADER, verifyWebhookSignature } from '../webhook.js'

const TOKEN = 'a1b2c3d4-e5f6-7a8b-9c0d-e1f2a3b4c5d6'
const BODY =
  '{"eventNotifications":[{"realmId":"9341453050298765","dataChangeEvent":{"entities":[{"name":"Invoice","id":"129","operation":"Update","lastUpdated":"2026-12-17T15:00:00.000Z"}]}}]}'

/**
 * Signs a body the way Intuit documents it.
 * @param body - The raw body.
 * @param key - The verifier token.
 * @returns The base64 signature.
 */
const sign = (body: string, key = TOKEN): string =>
  createHmac('sha256', key).update(body, 'utf8').digest('base64')

describe('verifyWebhookSignature', () => {
  const originalEnv = process.env

  beforeEach(() => {
    process.env = { ...originalEnv }
    delete process.env.QUICKBOOKS_VERIFIER_TOKEN
  })

  afterEach(() => {
    process.env = originalEnv
  })

  it("names Intuit's signature header the way Node exposes it", () => {
    expect(QUICKBOOKS_SIGNATURE_HEADER).toBe('intuit-signature')
  })

  it('accepts a correctly signed string body', () => {
    expect(verifyWebhookSignature(BODY, sign(BODY), TOKEN)).toBe(true)
  })

  it('accepts a correctly signed Buffer body', () => {
    expect(verifyWebhookSignature(Buffer.from(BODY, 'utf8'), sign(BODY), TOKEN)).toBe(true)
  })

  it('accepts a correctly signed Uint8Array body', () => {
    expect(verifyWebhookSignature(new TextEncoder().encode(BODY), sign(BODY), TOKEN)).toBe(true)
  })

  it('reads QUICKBOOKS_VERIFIER_TOKEN on each call when no token is passed', () => {
    process.env.QUICKBOOKS_VERIFIER_TOKEN = TOKEN
    expect(verifyWebhookSignature(BODY, sign(BODY))).toBe(true)

    process.env.QUICKBOOKS_VERIFIER_TOKEN = 'rotated-token'
    expect(verifyWebhookSignature(BODY, sign(BODY))).toBe(false)
    expect(verifyWebhookSignature(BODY, sign(BODY, 'rotated-token'))).toBe(true)
  })

  it('prefers an explicit token over QUICKBOOKS_VERIFIER_TOKEN', () => {
    process.env.QUICKBOOKS_VERIFIER_TOKEN = 'other-token'
    expect(verifyWebhookSignature(BODY, sign(BODY), TOKEN)).toBe(true)
  })

  it('rejects a signature made with another token', () => {
    expect(verifyWebhookSignature(BODY, sign(BODY, 'attacker-token'), TOKEN)).toBe(false)
  })

  it('rejects a tampered body', () => {
    expect(verifyWebhookSignature(BODY.replace('Update', 'Delete'), sign(BODY), TOKEN)).toBe(false)
  })

  it('rejects a body that was parsed and re-serialized with different bytes', () => {
    const reserialized = JSON.stringify(JSON.parse(BODY), null, 2)
    expect(verifyWebhookSignature(reserialized, sign(BODY), TOKEN)).toBe(false)
  })

  it.each([
    ['a missing header', undefined],
    ['an empty header', ''],
    ['a repeated header', [sign(BODY), sign(BODY)]],
    ['a hex digest', createHmac('sha256', TOKEN).update(BODY).digest('hex')],
    ['a truncated signature', sign(BODY).slice(0, 20)],
    ['a signature with a prefix', `sha256=${sign(BODY)}`],
    ['base64 of the wrong length', Buffer.alloc(16).toString('base64')],
  ])('returns false for %s', (_label, header) => {
    expect(verifyWebhookSignature(BODY, header, TOKEN)).toBe(false)
  })

  it('throws the tagged config-missing error when no verifier token is configured', () => {
    let error: unknown
    try {
      verifyWebhookSignature(BODY, sign(BODY))
    } catch (caught) {
      error = caught
    }

    expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
    expect((error as Error).message).toMatch(/QUICKBOOKS_VERIFIER_TOKEN/)
  })

  it('throws a TypeError naming the fix for a parsed body', () => {
    expect(() =>
      verifyWebhookSignature(JSON.parse(BODY) as unknown as string, sign(BODY), TOKEN),
    ).toThrow(/rawBody must be the raw request body .*express\.raw/)
  })
})
