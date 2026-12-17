/**
 * Unit tests for `verifyPersonaSignature` — the `Persona-Signature` header
 * format (`t=<unix>,v1=<hex>` sets, space-separated while a secret rotates).
 *
 * @module
 */

import { createHmac } from 'node:crypto'

import { describe, expect, it } from 'vitest'

import { PersonaWebhookError } from '../errors.js'
import {
  PERSONA_DEFAULT_WEBHOOK_TOLERANCE_SECONDS,
  PERSONA_SIGNATURE_HEADER,
  verifyPersonaSignature,
} from '../signature.js'

const SECRET = 'wbhsec_test_secret'
const OLD_SECRET = 'wbhsec_old_secret'
const T = 1_700_000_000
const NOW_MS = T * 1000 + 1_000
const BODY = '{"data":{"type":"event"}}'

/**
 * Computes the v1 signature Persona would send.
 * @param body - Raw body.
 * @param timestamp - Unix seconds.
 * @param secret - Webhook secret.
 * @returns Hex HMAC-SHA256.
 */
const sign = (body: string | Buffer, timestamp: number, secret: string = SECRET): string =>
  createHmac('sha256', secret).update(`${timestamp}.`, 'utf8').update(body).digest('hex')

/**
 * Runs the verifier and returns the refusal reason (or `'ok'`).
 * @param header - Signature header.
 * @param body - Raw body.
 * @param now - Current epoch ms.
 * @returns The PersonaWebhookError reason, or `'ok'` when accepted.
 */
const outcome = (
  header: string | undefined,
  body: string | Buffer = BODY,
  now = NOW_MS,
): string => {
  try {
    verifyPersonaSignature(body, header, SECRET, 300, now)
    return 'ok'
  } catch (error) {
    if (error instanceof PersonaWebhookError) return error.reason
    throw error
  }
}

describe('verifyPersonaSignature', () => {
  it('exports the header name and default tolerance', () => {
    expect(PERSONA_SIGNATURE_HEADER).toBe('persona-signature')
    expect(PERSONA_DEFAULT_WEBHOOK_TOLERANCE_SECONDS).toBe(300)
  })

  it('accepts a single valid set', () => {
    expect(outcome(`t=${T},v1=${sign(BODY, T)}`)).toBe('ok')
  })

  it('accepts raw Buffers, uppercase hex and whitespace around separators', () => {
    const body = Buffer.from(BODY, 'utf8')
    expect(outcome(`  t=${T}, v1=${sign(body, T).toUpperCase()}  `, body)).toBe('ok')
  })

  it('accepts any matching set while a secret rotates, in either order', () => {
    const oldSet = `t=${T},v1=${sign(BODY, T, OLD_SECRET)}`
    const newSet = `t=${T},v1=${sign(BODY, T)}`
    expect(outcome(`${oldSet} ${newSet}`)).toBe('ok')
    expect(outcome(`${newSet} ${oldSet}`)).toBe('ok')
  })

  it('refuses a missing or blank header', () => {
    expect(outcome(undefined)).toBe('signature_missing')
    expect(outcome('   ')).toBe('signature_missing')
  })

  it('refuses headers with no complete set', () => {
    expect(outcome('garbage')).toBe('signature_malformed')
    expect(outcome(`t=${T}`)).toBe('signature_malformed')
    expect(outcome(`v1=${sign(BODY, T)}`)).toBe('signature_malformed')
    expect(outcome(`t=${T}abc,v1=${sign(BODY, T)}`)).toBe('signature_malformed')
    expect(outcome(`t=,v1=${sign(BODY, T)}`)).toBe('signature_malformed')
  })

  it('refuses a v1 that precedes every t (it belongs to no set)', () => {
    expect(outcome(`v1=${sign(BODY, T)},t=${T}`)).toBe('signature_malformed')
  })

  it('refuses a tampered body and a wrong secret', () => {
    expect(outcome(`t=${T},v1=${sign(BODY, T)}`, `${BODY} `)).toBe('signature_mismatch')
    expect(outcome(`t=${T},v1=${sign(BODY, T, OLD_SECRET)}`)).toBe('signature_mismatch')
    expect(outcome(`t=${T},v1=abc`)).toBe('signature_mismatch')
  })

  it('refuses a signature computed for a different timestamp', () => {
    expect(outcome(`t=${T},v1=${sign(BODY, T - 1)}`)).toBe('signature_mismatch')
  })

  it('enforces the tolerance window on both sides', () => {
    const header = `t=${T},v1=${sign(BODY, T)}`
    expect(outcome(header, BODY, (T + 300) * 1000)).toBe('ok')
    expect(outcome(header, BODY, (T + 301) * 1000)).toBe('signature_expired')
    expect(outcome(header, BODY, (T - 301) * 1000)).toBe('signature_expired')
  })

  it('does not let a stale valid set rescue a fresh forged one', () => {
    const stale = T - 3_600
    const header = `t=${stale},v1=${sign(BODY, stale)} t=${T},v1=${'0'.repeat(64)}`
    expect(outcome(header)).toBe('signature_mismatch')
  })

  it('uses the 300 s default tolerance and the current clock when omitted', () => {
    const now = Math.floor(Date.now() / 1000)
    expect(() =>
      verifyPersonaSignature(BODY, `t=${now},v1=${sign(BODY, now)}`, SECRET),
    ).not.toThrow()
    const old = now - 301
    expect(() => verifyPersonaSignature(BODY, `t=${old},v1=${sign(BODY, old)}`, SECRET)).toThrow(
      'Persona webhook signature expired',
    )
  })

  it('never puts the secret in the error message', () => {
    try {
      verifyPersonaSignature(BODY, `t=${T},v1=ff`, SECRET, 300, NOW_MS)
      expect.unreachable('should have thrown')
    } catch (error) {
      expect(error).toBeInstanceOf(PersonaWebhookError)
      expect(String(error)).not.toContain(SECRET)
    }
  })
})
