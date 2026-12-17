/**
 * Tests for session tokens: format, entropy, hashing and constant-time comparison.
 *
 * @module
 */

import type * as NodeCrypto from 'node:crypto'
import { createHash, timingSafeEqual } from 'node:crypto'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { createProvider } from '../provider.js'
import {
  hashToken,
  issueToken,
  parseTokenSessionId,
  SESSION_ID_PATTERN,
  TOKEN_SECRET_BYTES,
  tokenMatchesHash,
} from '../token.js'
import { createClock, startParams } from './helpers.js'

vi.mock('node:crypto', async (importOriginal) => {
  const actual = await importOriginal<typeof NodeCrypto>()
  return { ...actual, timingSafeEqual: vi.fn(actual.timingSafeEqual) }
})

const sha256Hex = (value: string): string => createHash('sha256').update(value).digest('hex')

describe('issueToken', () => {
  it('issues `<uuid>.<43 base64url chars>` carrying 256 random bits', () => {
    const { sessionId, token, tokenHash } = issueToken()
    const [idPart, secret] = token.split('.')

    expect(TOKEN_SECRET_BYTES).toBe(32)
    expect(token).toHaveLength(80)
    expect(idPart).toBe(sessionId)
    expect(SESSION_ID_PATTERN.test(sessionId)).toBe(true)
    expect(secret).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(Buffer.from(secret ?? '', 'base64url')).toHaveLength(32)
    expect(tokenHash).toBe(sha256Hex(token))
  })

  it('never repeats a session id or token', () => {
    const issued = Array.from({ length: 200 }, () => issueToken())

    expect(new Set(issued.map((t) => t.sessionId)).size).toBe(200)
    expect(new Set(issued.map((t) => t.token)).size).toBe(200)
  })
})

describe('hashToken', () => {
  it('is lowercase hex SHA-256', () => {
    expect(hashToken('abc')).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    )
  })
})

describe('parseTokenSessionId', () => {
  it('returns the session id of a well-formed token', () => {
    const { sessionId, token } = issueToken()

    expect(parseTokenSessionId(token)).toBe(sessionId)
  })

  it.each([
    ['a non-string', 42],
    ['null', null],
    ['an empty string', ''],
    ['a token without the dot', issueToken().token.replace('.', '')],
    ['an upper-case id', issueToken().token.toUpperCase()],
    ['a short secret', issueToken().token.slice(0, -1)],
    ['an extra character', `${issueToken().token}A`],
    ['a non-base64url secret', `${issueToken().token.slice(0, -1)}=`],
    ['a long string', 'x'.repeat(10_000)],
  ])('returns null for %s', (_label, value) => {
    expect(parseTokenSessionId(value)).toBeNull()
  })
})

describe('tokenMatchesHash', () => {
  afterEach(() => {
    vi.mocked(timingSafeEqual).mockClear()
  })

  it('accepts the token its hash came from, comparing with timingSafeEqual', () => {
    const { token, tokenHash } = issueToken()

    expect(tokenMatchesHash(token, tokenHash)).toBe(true)
    expect(timingSafeEqual).toHaveBeenCalledTimes(1)
  })

  it('rejects a token that differs in one character', () => {
    const { token, tokenHash } = issueToken()
    const last = token.at(-1) === 'A' ? 'B' : 'A'

    expect(tokenMatchesHash(`${token.slice(0, -1)}${last}`, tokenHash)).toBe(false)
    expect(timingSafeEqual).toHaveBeenCalledTimes(1)
  })

  it('rejects a malformed stored hash without throwing', () => {
    const { token } = issueToken()

    expect(tokenMatchesHash(token, 'not-a-hash')).toBe(false)
    expect(tokenMatchesHash(token, 'A'.repeat(64))).toBe(false)
    expect(tokenMatchesHash(token, '')).toBe(false)
  })
})

describe('provider token handling', () => {
  afterEach(() => {
    vi.mocked(timingSafeEqual).mockClear()
  })

  it('verify() compares the presented token with timingSafeEqual', async () => {
    const provider = createProvider({ audit: false, now: createClock().now })
    const { token } = await provider.start(startParams())
    vi.mocked(timingSafeEqual).mockClear()

    await expect(provider.verify(token)).resolves.not.toBeNull()
    expect(timingSafeEqual).toHaveBeenCalledTimes(1)
  })

  it('verify() skips the comparison for input that is not a token', async () => {
    const provider = createProvider({ audit: false })

    await expect(provider.verify('not-a-token')).resolves.toBeNull()
    expect(timingSafeEqual).not.toHaveBeenCalled()
  })
})
