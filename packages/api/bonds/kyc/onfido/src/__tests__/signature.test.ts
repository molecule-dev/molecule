/**
 * Unit tests for the standalone helpers: webhook signature verification,
 * session-id formatting/parsing, and base-URL resolution.
 *
 * @module
 */

import { createHmac } from 'node:crypto'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import {
  ONFIDO_API_VERSION,
  ONFIDO_DEFAULT_BASE_URL,
  ONFIDO_REGION_BASE_URLS,
  resolveOnfidoBaseUrl,
} from '../config.js'
import { OnfidoWebhookError } from '../errors.js'
import { formatOnfidoSessionId, parseOnfidoSessionId } from '../session-id.js'
import { ONFIDO_SIGNATURE_HEADER, verifyOnfidoSignature } from '../signature.js'

const TOKEN = 'test-webhook-token'

const sign = (body: string | Buffer, token: string = TOKEN): string =>
  createHmac('sha256', token).update(body).digest('hex')

/**
 * Runs `fn` and returns what it threw.
 *
 * @param fn - The function expected to throw.
 * @returns The thrown value.
 */
const thrownBy = (fn: () => void): unknown => {
  try {
    fn()
  } catch (error) {
    return error
  }
  throw new Error('expected the call to throw')
}

describe('verifyOnfidoSignature', () => {
  const body = '{"payload":{"action":"workflow_run.completed"}}'

  it('uses the lower-cased X-SHA2-Signature header name', () => {
    expect(ONFIDO_SIGNATURE_HEADER).toBe('x-sha2-signature')
  })

  it('accepts a valid hex digest of the raw body', () => {
    expect(() => verifyOnfidoSignature(body, sign(body), TOKEN)).not.toThrow()
  })

  it('accepts upper-case hex and surrounding whitespace', () => {
    expect(() => verifyOnfidoSignature(body, `  ${sign(body).toUpperCase()} `, TOKEN)).not.toThrow()
  })

  it('signs the exact bytes of a Buffer body, including non-UTF-8 bytes', () => {
    const raw = Buffer.from([0x7b, 0xff, 0xfe, 0x7d])
    expect(() => verifyOnfidoSignature(raw, sign(raw), TOKEN)).not.toThrow()
    // The same bytes decoded as UTF-8 are different bytes: the signature must not match.
    expect(() => verifyOnfidoSignature(raw.toString('utf8'), sign(raw), TOKEN)).toThrow(
      'Onfido webhook signature mismatch',
    )
  })

  it.each([
    ['missing', undefined, 'signature_missing'],
    ['empty', '   ', 'signature_missing'],
    ['too short', 'abcd', 'signature_malformed'],
    ['not hex', 'z'.repeat(64), 'signature_malformed'],
    ['a sha1 length digest', 'a'.repeat(40), 'signature_malformed'],
  ])('rejects a %s signature', (_label, signature, reason) => {
    const error = thrownBy(() => verifyOnfidoSignature(body, signature, TOKEN))
    expect(error).toBeInstanceOf(OnfidoWebhookError)
    expect(error).toMatchObject({ reason })
  })

  it('rejects a tampered body and a digest made with another token', () => {
    const tampered = thrownBy(() => verifyOnfidoSignature(`${body} `, sign(body), TOKEN))
    expect(tampered).toMatchObject({ reason: 'signature_mismatch' })
    const otherToken = thrownBy(() => verifyOnfidoSignature(body, sign(body, 'other'), TOKEN))
    expect(otherToken).toMatchObject({ reason: 'signature_mismatch' })
  })

  it('never puts the token in the error message', () => {
    const error = thrownBy(() => verifyOnfidoSignature(body, 'f'.repeat(64), TOKEN))
    expect((error as Error).message).not.toContain(TOKEN)
  })
})

describe('session ids', () => {
  it('round-trips workflow run and check ids', () => {
    expect(formatOnfidoSessionId('workflow_run', 'run-1')).toBe('workflow_run:run-1')
    expect(parseOnfidoSessionId('workflow_run:run-1')).toEqual({
      kind: 'workflow_run',
      id: 'run-1',
    })
    expect(parseOnfidoSessionId('check:chk-1')).toEqual({ kind: 'check', id: 'chk-1' })
  })

  it('keeps colons inside the raw id', () => {
    expect(parseOnfidoSessionId('check:a:b')).toEqual({ kind: 'check', id: 'a:b' })
  })

  it.each(['run-1', 'applicant:abc', 'check:', ':abc', ''])(
    'rejects %j, which this bond did not create',
    (sessionId) => {
      expect(() => parseOnfidoSessionId(sessionId)).toThrow(TypeError)
    },
  )
})

describe('resolveOnfidoBaseUrl', () => {
  const originalEnv = process.env

  beforeEach(() => {
    process.env = { ...originalEnv }
    delete process.env.ONFIDO_BASE_URL
    delete process.env.ONFIDO_REGION
  })

  afterEach(() => {
    process.env = originalEnv
  })

  it('defaults to the EU v3.6 host', () => {
    expect(ONFIDO_API_VERSION).toBe('v3.6')
    expect(ONFIDO_DEFAULT_BASE_URL).toBe('https://api.eu.onfido.com/v3.6')
    expect(resolveOnfidoBaseUrl()).toBe(ONFIDO_DEFAULT_BASE_URL)
  })

  it('maps every region to its own host', () => {
    expect(ONFIDO_REGION_BASE_URLS).toEqual({
      eu: 'https://api.eu.onfido.com/v3.6',
      us: 'https://api.us.onfido.com/v3.6',
      ca: 'https://api.ca.onfido.com/v3.6',
    })
    process.env.ONFIDO_REGION = ' US '
    expect(resolveOnfidoBaseUrl()).toBe('https://api.us.onfido.com/v3.6')
    expect(resolveOnfidoBaseUrl({ region: 'ca' })).toBe('https://api.ca.onfido.com/v3.6')
  })

  it('rejects an unknown region, including inherited object keys', () => {
    process.env.ONFIDO_REGION = 'ap'
    expect(() => resolveOnfidoBaseUrl()).toThrow('ONFIDO_REGION must be one of eu, us or ca')
    expect(() => resolveOnfidoBaseUrl({ region: 'constructor' })).toThrow(TypeError)
  })

  it('prefers an explicit base URL, then ONFIDO_BASE_URL, trimming trailing slashes', () => {
    process.env.ONFIDO_REGION = 'us'
    process.env.ONFIDO_BASE_URL = 'http://localhost:9999/v3.6//'
    expect(resolveOnfidoBaseUrl()).toBe('http://localhost:9999/v3.6')
    expect(resolveOnfidoBaseUrl({ baseUrl: 'https://proxy.test/onfido/' })).toBe(
      'https://proxy.test/onfido',
    )
  })

  it('reads the environment on every call', () => {
    expect(resolveOnfidoBaseUrl()).toBe(ONFIDO_DEFAULT_BASE_URL)
    process.env.ONFIDO_REGION = 'ca'
    expect(resolveOnfidoBaseUrl()).toBe('https://api.ca.onfido.com/v3.6')
  })
})
