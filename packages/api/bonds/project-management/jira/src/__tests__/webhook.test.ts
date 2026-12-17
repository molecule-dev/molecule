/**
 * Tests for Jira webhook signature verification (`X-Hub-Signature: sha256=<hex>`).
 *
 * @module
 */

import { createHmac } from 'node:crypto'

import { describe, expect, it } from 'vitest'

import { JIRA_SIGNATURE_HEADER, verifyWebhookSignature } from '../index.js'
import { rejectionOf, untyped, useJiraTestEnv } from './helpers.js'

const SECRET = 'jira-webhook-test-secret-0123456789'

const BODY = JSON.stringify({
  timestamp: 1_766_000_000_000,
  webhookEvent: 'jira:issue_created',
  issue: { id: '10042', key: 'ENG-123', fields: { summary: 'Ünïcödé title' } },
})

const hex = (body: string | Buffer, secret = SECRET): string =>
  createHmac('sha256', secret).update(body).digest('hex')

const sign = (body: string | Buffer, secret = SECRET): string => `sha256=${hex(body, secret)}`

describe('verifyWebhookSignature', () => {
  useJiraTestEnv()

  it('uses the X-Hub-Signature header', () => {
    expect(JIRA_SIGNATURE_HEADER).toBe('x-hub-signature')
  })

  it('accepts an authentic request (string, Buffer or Uint8Array body)', () => {
    expect(verifyWebhookSignature(BODY, sign(BODY), SECRET)).toBe(true)
    expect(verifyWebhookSignature(Buffer.from(BODY, 'utf8'), sign(BODY), SECRET)).toBe(true)
    expect(verifyWebhookSignature(new Uint8Array(Buffer.from(BODY)), sign(BODY), SECRET)).toBe(true)
  })

  it('accepts upper-case hex, an upper-case method and surrounding whitespace', () => {
    expect(verifyWebhookSignature(BODY, ` SHA256=${hex(BODY).toUpperCase()} `, SECRET)).toBe(true)
  })

  it('reads JIRA_WEBHOOK_SECRET on each call when no secret is passed', () => {
    process.env.JIRA_WEBHOOK_SECRET = SECRET

    expect(verifyWebhookSignature(BODY, sign(BODY))).toBe(true)
    expect(verifyWebhookSignature(BODY, sign(BODY), '')).toBe(true)
  })

  it('rejects a wrong secret, a tampered body and a truncated signature', () => {
    expect(verifyWebhookSignature(BODY, sign(BODY, 'other'), SECRET)).toBe(false)
    expect(verifyWebhookSignature(BODY.replace('ENG-123', 'ENG-124'), sign(BODY), SECRET)).toBe(
      false,
    )
    expect(verifyWebhookSignature(BODY, sign(BODY).slice(0, -1), SECRET)).toBe(false)
  })

  it.each([
    ['missing', undefined],
    ['null', null],
    ['empty', ''],
    ['blank', '   '],
    ['repeated', [`sha256=${'a'.repeat(64)}`, `sha256=${'b'.repeat(64)}`]],
    ['without the method', 'a'.repeat(64)],
    ['another method', `sha1=${'a'.repeat(40)}`],
    ['sha512', `sha512=${'a'.repeat(128)}`],
    ['not hex', `sha256=${'z'.repeat(64)}`],
    ['base64', `sha256=${Buffer.alloc(32).toString('base64')}`],
    ['too long', `sha256=${'a'.repeat(66)}`],
  ])('rejects a %s signature header without throwing', (_case, header) => {
    expect(verifyWebhookSignature(BODY, untyped(header), SECRET)).toBe(false)
  })

  it('rejects the bare hex digest of the right body (the method prefix is required)', () => {
    expect(verifyWebhookSignature(BODY, hex(BODY), SECRET)).toBe(false)
  })

  it('throws a tagged config-missing error when no secret is configured', async () => {
    const error = await rejectionOf(() => verifyWebhookSignature(BODY, sign(BODY)))

    expect((error as Error).message).toMatch(/JIRA_WEBHOOK_SECRET is not set/)
    expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
  })

  it('throws a TypeError for a parsed body instead of rejecting every request', () => {
    const parsed = JSON.parse(BODY) as unknown

    expect(() => verifyWebhookSignature(untyped(parsed), sign(BODY), SECRET)).toThrow(
      /rawBody must be the raw request body/,
    )
  })
})
