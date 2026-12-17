/**
 * Tests for `X-Inngest-Signature` signing and verification.
 *
 * The expected digests are computed here independently (one HMAC over
 * `body + timestamp`, keyed with the signing key minus its `signkey-<env>-`
 * prefix), the scheme Inngest's SDKs use.
 *
 * @module
 */

import { createHmac } from 'node:crypto'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  createInngestSignature,
  INNGEST_SIGNATURE_HEADER,
  INNGEST_SIGNATURE_TOLERANCE_SECONDS,
  InngestSignatureError,
  verifyInngestSignature,
} from '../signature.js'

const SIGNING_KEY = 'signkey-prod-' + '6f3e1c0a9b8d7e6f5a4b3c2d1e0f9a8b'
const KEY_MATERIAL = '6f3e1c0a9b8d7e6f5a4b3c2d1e0f9a8b'
const FALLBACK_KEY = 'signkey-prod-' + '0000aaaa1111bbbb2222cccc3333dddd'
const BODY =
  '{"event":{"name":"molecule/workflow.instance.transitioned","data":{"instanceId":"inst-1"}}}'
const NOW = 1_797_501_600

/**
 * Computes the expected header value independently of the module under test.
 *
 * @param body - The raw body.
 * @param keyMaterial - The signing key without its prefix.
 * @param ts - The timestamp in Unix seconds.
 * @returns The `t=...&s=...` header value.
 */
const expectedHeader = (body: string, keyMaterial: string, ts: number): string =>
  `t=${ts}&s=${createHmac('sha256', keyMaterial).update(`${body}${ts}`).digest('hex')}`

/**
 * Runs a verification and returns what it threw.
 *
 * @param run - The verification to run.
 * @returns The thrown value, or `undefined` when nothing was thrown.
 */
const thrownBy = (run: () => void): unknown => {
  try {
    run()
    return undefined
  } catch (error) {
    return error
  }
}

describe('X-Inngest-Signature', () => {
  const originalEnv = process.env

  beforeEach(() => {
    vi.resetAllMocks()
    process.env = { ...originalEnv }
    delete process.env.INNGEST_SIGNING_KEY_FALLBACK
    process.env.INNGEST_SIGNING_KEY = SIGNING_KEY
  })

  afterEach(() => {
    vi.useRealTimers()
    process.env = originalEnv
  })

  it('exports the header name and the default tolerance', () => {
    expect(INNGEST_SIGNATURE_HEADER).toBe('x-inngest-signature')
    expect(INNGEST_SIGNATURE_TOLERANCE_SECONDS).toBe(300)
  })

  describe('createInngestSignature', () => {
    it('signs body + timestamp with the key material after the signkey-<env>- prefix', () => {
      const header = createInngestSignature(BODY, SIGNING_KEY, NOW)

      expect(header).toBe(expectedHeader(BODY, KEY_MATERIAL, NOW))
      expect(createInngestSignature(BODY, KEY_MATERIAL, NOW)).toBe(header)
      expect(createInngestSignature(Buffer.from(BODY), SIGNING_KEY, NOW)).toBe(header)
    })

    it('defaults the timestamp to now (whole seconds)', () => {
      vi.useFakeTimers()
      vi.setSystemTime(new Date(NOW * 1000 + 750))

      expect(createInngestSignature(BODY, SIGNING_KEY)).toBe(
        expectedHeader(BODY, KEY_MATERIAL, NOW),
      )
    })

    it('rejects an empty key or a parsed body', () => {
      expect(() => createInngestSignature(BODY, 'signkey-prod-')).toThrow(TypeError)
      expect(() =>
        createInngestSignature({ event: {} } as unknown as string, SIGNING_KEY, NOW),
      ).toThrow('RAW request body')
    })
  })

  describe('verifyInngestSignature', () => {
    it('accepts a valid signature over a string or Buffer body', () => {
      const header = expectedHeader(BODY, KEY_MATERIAL, NOW)

      expect(verifyInngestSignature(BODY, header, { nowSeconds: NOW })).toBeUndefined()
      expect(
        verifyInngestSignature(Buffer.from(BODY, 'utf8'), header, { nowSeconds: NOW + 10 }),
      ).toBeUndefined()
    })

    it('accepts a single-element header array (Node IncomingHttpHeaders)', () => {
      const header = expectedHeader(BODY, KEY_MATERIAL, NOW)

      expect(() => verifyInngestSignature(BODY, [header], { nowSeconds: NOW })).not.toThrow()
    })

    it('uses the current time by default', () => {
      vi.useFakeTimers()
      vi.setSystemTime(new Date((NOW + 60) * 1000))

      expect(() =>
        verifyInngestSignature(BODY, expectedHeader(BODY, KEY_MATERIAL, NOW)),
      ).not.toThrow()
    })

    it.each([[undefined], [null], [''], [[]]])(
      "refuses a missing header (%j) with reason 'missing', tagged 401",
      (header) => {
        const error = thrownBy(() =>
          verifyInngestSignature(BODY, header as string | null | undefined, { nowSeconds: NOW }),
        )

        expect(error).toBeInstanceOf(InngestSignatureError)
        expect(error).toMatchObject({
          name: 'InngestSignatureError',
          reason: 'missing',
          statusCode: 401,
          errorKey: 'workflow.error.invalidSignature',
          message: 'Missing X-Inngest-Signature header',
        })
      },
    )

    it.each([
      ['garbage'],
      [`t=abc&s=${'a'.repeat(64)}`],
      [`t=${NOW}`],
      [`s=${'a'.repeat(64)}`],
      [`t=${NOW}&s=${'A'.repeat(64)}`],
      [`t=${NOW}&s=${'a'.repeat(63)}`],
    ])("refuses a malformed header %j with reason 'malformed'", (header) => {
      const error = thrownBy(() => verifyInngestSignature(BODY, header, { nowSeconds: NOW }))

      expect(error).toBeInstanceOf(InngestSignatureError)
      expect((error as InngestSignatureError).reason).toBe('malformed')
    })

    it('refuses several signature headers', () => {
      const header = expectedHeader(BODY, KEY_MATERIAL, NOW)

      const error = thrownBy(() =>
        verifyInngestSignature(BODY, [header, header], { nowSeconds: NOW }),
      )

      expect((error as InngestSignatureError).reason).toBe('malformed')
    })

    it.each([
      ['stale', NOW - 301],
      ['future', NOW + 301],
    ])("refuses a %s timestamp beyond 5 minutes with reason 'expired'", (_label, ts) => {
      const header = expectedHeader(BODY, KEY_MATERIAL, ts)

      const error = thrownBy(() => verifyInngestSignature(BODY, header, { nowSeconds: NOW }))

      expect((error as InngestSignatureError).reason).toBe('expired')
    })

    it('accepts a timestamp exactly at the tolerance and honors toleranceSeconds', () => {
      const header = expectedHeader(BODY, KEY_MATERIAL, NOW - 300)

      expect(() => verifyInngestSignature(BODY, header, { nowSeconds: NOW })).not.toThrow()
      const error = thrownBy(() =>
        verifyInngestSignature(BODY, header, { nowSeconds: NOW, toleranceSeconds: 60 }),
      )
      expect((error as InngestSignatureError).reason).toBe('expired')
    })

    it.each([
      ['a tampered body', `${BODY} `, expectedHeader(BODY, KEY_MATERIAL, NOW)],
      ['another key', BODY, expectedHeader(BODY, 'some-other-key', NOW)],
      [
        'a swapped timestamp',
        BODY,
        `t=${NOW}&s=${createHmac('sha256', KEY_MATERIAL)
          .update(`${BODY}${NOW - 1}`)
          .digest('hex')}`,
      ],
    ])("refuses %s with reason 'mismatch'", (_label, body, header) => {
      const error = thrownBy(() => verifyInngestSignature(body, header, { nowSeconds: NOW }))

      expect(error).toBeInstanceOf(InngestSignatureError)
      expect((error as InngestSignatureError).reason).toBe('mismatch')
      expect((error as Error).message).toBe('X-Inngest-Signature does not match the request body')
    })

    it('accepts a signature made with INNGEST_SIGNING_KEY_FALLBACK only while it is set', () => {
      const header = createInngestSignature(BODY, FALLBACK_KEY, NOW)

      const before = thrownBy(() => verifyInngestSignature(BODY, header, { nowSeconds: NOW }))
      expect((before as InngestSignatureError).reason).toBe('mismatch')

      process.env.INNGEST_SIGNING_KEY_FALLBACK = FALLBACK_KEY
      expect(() => verifyInngestSignature(BODY, header, { nowSeconds: NOW })).not.toThrow()
    })

    it('throws a tagged config-missing error when INNGEST_SIGNING_KEY is unset', () => {
      delete process.env.INNGEST_SIGNING_KEY

      const error = thrownBy(() =>
        verifyInngestSignature(BODY, expectedHeader(BODY, KEY_MATERIAL, NOW), { nowSeconds: NOW }),
      )

      expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
      expect((error as Error).message).toContain('INNGEST_SIGNING_KEY')
    })

    it('throws a TypeError naming the fix when given a parsed JSON body', () => {
      const parsed = JSON.parse(BODY) as unknown as string

      expect(() =>
        verifyInngestSignature(parsed, expectedHeader(BODY, KEY_MATERIAL, NOW), {
          nowSeconds: NOW,
        }),
      ).toThrow(/RAW request body.*express\.raw/)
    })

    it('rejects an invalid toleranceSeconds', () => {
      const header = expectedHeader(BODY, KEY_MATERIAL, NOW)

      expect(() =>
        verifyInngestSignature(BODY, header, { nowSeconds: NOW, toleranceSeconds: -1 }),
      ).toThrow('toleranceSeconds')
      expect(() =>
        verifyInngestSignature(BODY, header, { nowSeconds: NOW, toleranceSeconds: Number.NaN }),
      ).toThrow('toleranceSeconds')
    })
  })
})
