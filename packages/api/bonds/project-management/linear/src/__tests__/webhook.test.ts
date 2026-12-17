/**
 * Tests for Linear webhook signature verification and its replay guard.
 *
 * @module
 */

import { createHmac } from 'node:crypto'

import { describe, expect, it } from 'vitest'

import {
  LINEAR_SIGNATURE_HEADER,
  LINEAR_WEBHOOK_TIMESTAMP_FIELD,
  LINEAR_WEBHOOK_TOLERANCE_MS,
  verifyWebhookSignature,
} from '../index.js'
import { rejectionOf, untyped, useLinearTestEnv } from './helpers.js'

const SECRET = 'lin_wh_' + 'test_secret_0123456789'
const NOW = 1_766_000_000_000

const bodyAt = (timestamp: unknown): string =>
  JSON.stringify({
    action: 'create',
    type: 'Issue',
    data: { id: 'x', title: 'Ünïcödé title' },
    [LINEAR_WEBHOOK_TIMESTAMP_FIELD]: timestamp,
  })

const sign = (body: string | Buffer, secret = SECRET): string =>
  createHmac('sha256', secret).update(body).digest('hex')

describe('verifyWebhookSignature', () => {
  useLinearTestEnv()

  it('uses the documented header, timestamp field and one-minute tolerance', () => {
    expect(LINEAR_SIGNATURE_HEADER).toBe('linear-signature')
    expect(LINEAR_WEBHOOK_TIMESTAMP_FIELD).toBe('webhookTimestamp')
    expect(LINEAR_WEBHOOK_TOLERANCE_MS).toBe(60_000)
  })

  it('accepts an authentic, fresh request (string or Buffer body)', () => {
    const body = bodyAt(NOW - 5_000)

    expect(verifyWebhookSignature(body, sign(body), SECRET, { now: NOW })).toBe(true)
    expect(
      verifyWebhookSignature(Buffer.from(body, 'utf8'), sign(body), SECRET, { now: NOW }),
    ).toBe(true)
    expect(
      verifyWebhookSignature(new Uint8Array(Buffer.from(body)), sign(body), SECRET, { now: NOW }),
    ).toBe(true)
  })

  it('accepts upper-case hex and surrounding whitespace in the header', () => {
    const body = bodyAt(NOW)

    expect(
      verifyWebhookSignature(body, ` ${sign(body).toUpperCase()} `, SECRET, { now: NOW }),
    ).toBe(true)
  })

  it('reads LINEAR_WEBHOOK_SECRET on each call when no secret is passed', () => {
    const body = bodyAt(NOW)
    process.env.LINEAR_WEBHOOK_SECRET = SECRET

    expect(verifyWebhookSignature(body, sign(body), undefined, { now: NOW })).toBe(true)
  })

  it('rejects a wrong secret, a tampered body and a truncated signature', () => {
    const body = bodyAt(NOW)
    const signature = sign(body)

    expect(verifyWebhookSignature(body, sign(body, 'other'), SECRET, { now: NOW })).toBe(false)
    expect(
      verifyWebhookSignature(body.replace('Issue', 'Comment'), signature, SECRET, { now: NOW }),
    ).toBe(false)
    expect(verifyWebhookSignature(body, signature.slice(0, 63), SECRET, { now: NOW })).toBe(false)
  })

  it.each([
    ['missing', undefined],
    ['null', null],
    ['empty', ''],
    ['repeated', ['a', 'b']],
    ['not hex', 'z'.repeat(64)],
    ['base64', Buffer.alloc(32).toString('base64')],
  ])('rejects a %s signature header without throwing', (_case, header) => {
    expect(verifyWebhookSignature(bodyAt(NOW), untyped(header), SECRET, { now: NOW })).toBe(false)
  })

  it('rejects a signed request older or newer than the tolerance (replay guard)', () => {
    const stale = bodyAt(NOW - LINEAR_WEBHOOK_TOLERANCE_MS - 1)
    const edge = bodyAt(NOW - LINEAR_WEBHOOK_TOLERANCE_MS)
    const future = bodyAt(NOW + LINEAR_WEBHOOK_TOLERANCE_MS + 1)

    expect(verifyWebhookSignature(stale, sign(stale), SECRET, { now: NOW })).toBe(false)
    expect(verifyWebhookSignature(edge, sign(edge), SECRET, { now: NOW })).toBe(true)
    expect(verifyWebhookSignature(future, sign(future), SECRET, { now: NOW })).toBe(false)
  })

  it('rejects a signed body without a numeric webhookTimestamp while the guard is on', () => {
    const noTimestamp = JSON.stringify({ action: 'create' })
    const stringTimestamp = bodyAt(String(NOW))
    const notJson = 'plain text'

    for (const body of [noTimestamp, stringTimestamp, notJson]) {
      expect(verifyWebhookSignature(body, sign(body), SECRET, { now: NOW })).toBe(false)
    }
  })

  it('honors a custom tolerance, and toleranceMs: false turns the guard off', () => {
    const old = bodyAt(NOW - 10 * 60_000)
    const noTimestamp = 'plain text'

    expect(
      verifyWebhookSignature(old, sign(old), SECRET, { now: NOW, toleranceMs: 11 * 60_000 }),
    ).toBe(true)
    expect(verifyWebhookSignature(old, sign(old), SECRET, { now: NOW, toleranceMs: false })).toBe(
      true,
    )
    expect(
      verifyWebhookSignature(noTimestamp, sign(noTimestamp), SECRET, { toleranceMs: false }),
    ).toBe(true)
    expect(verifyWebhookSignature(old, sign('x'), SECRET, { toleranceMs: false })).toBe(false)
  })

  it('uses the real clock by default', () => {
    const body = bodyAt(Date.now())

    expect(verifyWebhookSignature(body, sign(body), SECRET)).toBe(true)
  })

  it('throws a tagged config-missing error when no secret is configured', async () => {
    const body = bodyAt(NOW)
    const error = await rejectionOf(() => verifyWebhookSignature(body, sign(body)))

    expect((error as Error).message).toMatch(/LINEAR_WEBHOOK_SECRET is not set/)
    expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
  })

  it('throws a TypeError for a parsed body instead of rejecting every request', () => {
    const parsed = JSON.parse(bodyAt(NOW)) as unknown

    expect(() => verifyWebhookSignature(untyped(parsed), 'a'.repeat(64), SECRET)).toThrow(
      /rawBody must be the raw request body/,
    )
  })

  it.each([0, -1, Number.NaN, '60000', true])(
    'throws a TypeError for toleranceMs %j',
    (toleranceMs) => {
      expect(() =>
        verifyWebhookSignature(bodyAt(NOW), 'a'.repeat(64), SECRET, {
          toleranceMs: untyped(toleranceMs),
        }),
      ).toThrow(/toleranceMs must be a positive number/)
    },
  )
})
