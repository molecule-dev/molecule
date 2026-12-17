/**
 * Tests for the default email verification provider on the in-memory store.
 *
 * @module
 */

import type * as NodeCrypto from 'node:crypto'
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { unbond } from '@molecule/api-bond'
import {
  BOND_TYPE,
  type EmailVerificationProvider,
  issueEmailVerification,
  pruneExpiredEmailVerifications,
  revokeEmailVerifications,
  setProvider,
  verifyEmail,
} from '@molecule/api-email-verification'

import { createMemoryEmailVerificationStore } from '../memory-store.js'
import {
  createProvider,
  DEFAULT_TTL_SECONDS,
  MAX_TTL_SECONDS,
  provider as defaultProvider,
} from '../provider.js'
import type { EmailVerificationStore, StoredEmailVerification } from '../types.js'

vi.mock('node:crypto', async (importOriginal) => {
  const actual = await importOriginal<typeof NodeCrypto>()
  return {
    ...actual,
    randomBytes: vi.fn(actual.randomBytes),
    timingSafeEqual: vi.fn(actual.timingSafeEqual),
  }
})

const NOW = new Date('2026-12-17T12:00:00.000Z')
const DAY_MS = 86_400_000

/**
 * SHA-256 of a token, hex — what the store must hold.
 *
 * @param token - The raw token.
 * @returns The hex digest.
 */
const sha256 = (token: string): string => createHash('sha256').update(token).digest('hex')

/**
 * A store that records every record it is given, wrapping the memory store.
 *
 * @returns The store and the records it saw.
 */
const createRecordingStore = (): {
  store: EmailVerificationStore
  inserted: StoredEmailVerification[]
} => {
  const inner = createMemoryEmailVerificationStore()
  const inserted: StoredEmailVerification[] = []
  return {
    inserted,
    store: {
      ...inner,
      async insertAndSupersede(record: StoredEmailVerification): Promise<void> {
        inserted.push({ ...record })
        return inner.insertAndSupersede(record)
      },
    },
  }
}

describe('default email verification provider', () => {
  let store: EmailVerificationStore
  let ev: EmailVerificationProvider

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
    store = createMemoryEmailVerificationStore()
    ev = createProvider({ store })
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.clearAllMocks()
  })

  it("is named 'default'", () => {
    expect(ev.name).toBe('default')
    expect(defaultProvider.name).toBe('default')
  })

  describe('issue', () => {
    it('returns a 256-bit base64url token, a UUID id and a 24-hour expiry for signup by default', async () => {
      const issued = await ev.issue({ userId: 'user-1', email: 'ada@example.com' })

      expect(issued).toEqual({
        id: expect.stringMatching(
          /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
        ),
        token: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
        userId: 'user-1',
        email: 'ada@example.com',
        purpose: 'signup',
        expiresAt: new Date(NOW.getTime() + DAY_MS).toISOString(),
      })
      expect(DEFAULT_TTL_SECONDS).toBe(86_400)
    })

    it('draws exactly 32 bytes from randomBytes for the token', async () => {
      const { token } = await ev.issue({ userId: 'user-1', email: 'ada@example.com' })

      expect(randomBytes).toHaveBeenCalledWith(32)
      const drawn = vi.mocked(randomBytes).mock.results.at(-1)?.value as Buffer
      expect(drawn.toString('base64url')).toBe(token)
    })

    it('stores only the SHA-256 of the token, never the token itself', async () => {
      const recording = createRecordingStore()
      const issued = await createProvider({ store: recording.store }).issue({
        userId: 'user-1',
        email: 'ada@example.com',
      })

      expect(recording.inserted).toHaveLength(1)
      const [record] = recording.inserted
      expect(record.tokenHash).toBe(sha256(issued.token))
      expect(JSON.stringify(record)).not.toContain(issued.token)
      expect(record).toEqual({
        id: issued.id,
        userId: 'user-1',
        email: 'ada@example.com',
        purpose: 'signup',
        tokenHash: sha256(issued.token),
        createdAt: NOW.getTime(),
        expiresAt: NOW.getTime() + DAY_MS,
        usedAt: null,
        supersededAt: null,
      })
    })

    it('honours a per-call ttlSeconds and the provider default', async () => {
      const shortLived = createProvider({ store, ttlSeconds: 600 })

      await expect(
        shortLived.issue({ userId: 'user-1', email: 'ada@example.com' }),
      ).resolves.toMatchObject({ expiresAt: new Date(NOW.getTime() + 600_000).toISOString() })
      await expect(
        shortLived.issue({ userId: 'user-2', email: 'bo@example.com', ttlSeconds: 60 }),
      ).resolves.toMatchObject({ expiresAt: new Date(NOW.getTime() + 60_000).toISOString() })
    })

    it('issues a different token every time', async () => {
      const first = await ev.issue({ userId: 'user-1', email: 'ada@example.com' })
      const second = await ev.issue({ userId: 'user-2', email: 'bo@example.com' })
      expect(first.token).not.toBe(second.token)
      expect(first.id).not.toBe(second.id)
    })

    it.each([
      ['zero', 0],
      ['negative', -60],
      ['fractional', 1.5],
      ['milliseconds by mistake', 86_400_000],
      ['over 30 days', MAX_TTL_SECONDS + 1],
      ['NaN', Number.NaN],
      ['Infinity', Number.POSITIVE_INFINITY],
      ['a string', '3600'],
    ])('rejects a ttlSeconds that is %s', async (_label, ttlSeconds) => {
      await expect(
        ev.issue({ userId: 'user-1', email: 'ada@example.com', ttlSeconds: ttlSeconds as number }),
      ).rejects.toThrow(RangeError)
      expect(() => createProvider({ store, ttlSeconds: ttlSeconds as number })).toThrow(
        /whole number of SECONDS/,
      )
    })

    it('accepts the 30-day maximum', async () => {
      await expect(
        ev.issue({ userId: 'user-1', email: 'ada@example.com', ttlSeconds: MAX_TTL_SECONDS }),
      ).resolves.toMatchObject({
        expiresAt: new Date(NOW.getTime() + 30 * DAY_MS).toISOString(),
      })
    })

    it.each([
      ['empty', ''],
      ['blank', '   '],
      ['over 255 characters', 'u'.repeat(256)],
      ['not a string', 42],
    ])('rejects a userId that is %s', async (_label, userId) => {
      await expect(
        ev.issue({ userId: userId as string, email: 'ada@example.com' }),
      ).rejects.toThrow(TypeError)
    })

    it.each([
      ['empty', ''],
      ['missing @', 'ada.example.com'],
      ['two @', 'ada@lovelace@example.com'],
      ['a space', 'ada lovelace@example.com'],
      ['surrounding whitespace', ' ada@example.com '],
      ['a newline', 'ada@example.com\nBcc: mallory@example.com'],
      ['an empty local part', '@example.com'],
      ['an empty domain', 'ada@'],
      ['a control character', 'ada\u0000@example.com'],
      ['over 254 characters', `${'a'.repeat(243)}@example.com`],
      ['not a string', 7],
    ])('rejects an email that is %s, without echoing it', async (_label, email) => {
      const failure = ev.issue({ userId: 'user-1', email: email as string })
      await expect(failure).rejects.toThrow(TypeError)
      await expect(failure).rejects.not.toThrow(/mallory|lovelace|example\.com/)
    })

    it('accepts a 254-character address', async () => {
      const email = `${'a'.repeat(242)}@example.com`
      expect(email).toHaveLength(254)
      await expect(ev.issue({ userId: 'user-1', email })).resolves.toMatchObject({ email })
    })

    it('rejects an unknown purpose', async () => {
      await expect(
        ev.issue({
          userId: 'user-1',
          email: 'ada@example.com',
          purpose: 'password_reset' as 'signup',
        }),
      ).rejects.toThrow(/purpose must be 'signup' or 'email_change'/)
    })

    it('stores nothing when validation fails', async () => {
      const recording = createRecordingStore()
      await expect(
        createProvider({ store: recording.store }).issue({ userId: '', email: 'ada@example.com' }),
      ).rejects.toThrow()
      expect(recording.inserted).toHaveLength(0)
    })

    it('propagates a store failure', async () => {
      const failure = new Error('database down')
      const failing = createProvider({
        store: { ...store, insertAndSupersede: vi.fn().mockRejectedValue(failure) },
      })
      await expect(failing.issue({ userId: 'user-1', email: 'ada@example.com' })).rejects.toBe(
        failure,
      )
    })
  })

  describe('verify', () => {
    it('verifies a fresh token once and reports it used afterwards', async () => {
      const { token } = await ev.issue({
        userId: 'user-1',
        email: 'ada@example.com',
        purpose: 'email_change',
      })

      await expect(ev.verify(token)).resolves.toEqual({
        valid: true,
        userId: 'user-1',
        email: 'ada@example.com',
        purpose: 'email_change',
      })
      await expect(ev.verify(token)).resolves.toEqual({ valid: false, reason: 'used' })
    })

    it('re-checks the stored hash with timingSafeEqual', async () => {
      const { token } = await ev.issue({ userId: 'user-1', email: 'ada@example.com' })
      vi.mocked(timingSafeEqual).mockClear()

      await ev.verify(token)

      expect(timingSafeEqual).toHaveBeenCalledTimes(1)
      const [stored, presented] = vi.mocked(timingSafeEqual).mock.calls[0] as [Buffer, Buffer]
      expect(stored.toString('hex')).toBe(sha256(token))
      expect(presented.toString('hex')).toBe(sha256(token))
    })

    it('lets exactly one of many concurrent verifications succeed', async () => {
      const { token } = await ev.issue({ userId: 'user-1', email: 'ada@example.com' })

      const results = await Promise.all(Array.from({ length: 25 }, () => ev.verify(token)))

      expect(results.filter((result) => result.valid)).toHaveLength(1)
      expect(results.filter((result) => !result.valid)).toEqual(
        Array.from({ length: 24 }, () => ({ valid: false, reason: 'used' })),
      )
    })

    it('accepts a token until the last millisecond and rejects it at expiry', async () => {
      const first = await ev.issue({ userId: 'user-1', email: 'ada@example.com' })
      const second = await ev.issue({ userId: 'user-2', email: 'bo@example.com' })

      vi.setSystemTime(NOW.getTime() + DAY_MS - 1)
      await expect(ev.verify(first.token)).resolves.toMatchObject({ valid: true })

      vi.setSystemTime(NOW.getTime() + DAY_MS)
      await expect(ev.verify(second.token)).resolves.toEqual({ valid: false, reason: 'expired' })
    })

    it('reports a used token as used even after it expires', async () => {
      const { token } = await ev.issue({ userId: 'user-1', email: 'ada@example.com' })
      await ev.verify(token)

      vi.setSystemTime(NOW.getTime() + 2 * DAY_MS)
      await expect(ev.verify(token)).resolves.toEqual({ valid: false, reason: 'used' })
    })

    it('trims whitespace around a pasted token', async () => {
      const { token } = await ev.issue({ userId: 'user-1', email: 'ada@example.com' })
      await expect(ev.verify(`  ${token}\n`)).resolves.toMatchObject({ valid: true })
    })

    it('reports a well-formed token that was never issued as invalid', async () => {
      await ev.issue({ userId: 'user-1', email: 'ada@example.com' })
      await expect(ev.verify(randomBytes(32).toString('base64url'))).resolves.toEqual({
        valid: false,
        reason: 'invalid',
      })
    })

    it.each([
      ['empty', ''],
      ['truncated', 'abc'],
      ['padded', `${'a'.repeat(42)}=`],
      ['oversized', 'a'.repeat(10_000)],
      ['not a string', 12345],
      ['undefined', undefined],
      ['null', null],
      ['an object', { token: 'a'.repeat(43) }],
    ])('rejects a token that is %s without a store lookup', async (_label, token) => {
      const findByTokenHash = vi.fn(store.findByTokenHash)
      const guarded = createProvider({ store: { ...store, findByTokenHash } })

      await expect(guarded.verify(token as string)).resolves.toEqual({
        valid: false,
        reason: 'invalid',
      })
      expect(findByTokenHash).not.toHaveBeenCalled()
    })

    it('rejects a record whose stored hash does not match the presented token', async () => {
      const { token } = await ev.issue({ userId: 'user-1', email: 'ada@example.com' })
      const real = await store.findByTokenHash(sha256(token))
      if (!real) throw new Error('issued record not found')
      // A store whose lookup returns the right, consumable record with a wrong hash:
      // only the constant-time re-check stands between it and `valid: true`.
      const consume = vi.fn(store.consume)
      const lying = createProvider({
        store: {
          ...store,
          findByTokenHash: async () => ({ ...real, tokenHash: sha256('some other token') }),
          consume,
        },
      })

      await expect(lying.verify(token)).resolves.toEqual({ valid: false, reason: 'invalid' })
      expect(consume).not.toHaveBeenCalled()
      await expect(ev.verify(token)).resolves.toMatchObject({ valid: true })
    })

    it('rejects a stored record with an unknown purpose', async () => {
      const { token } = await ev.issue({ userId: 'user-1', email: 'ada@example.com' })
      const corrupt = createProvider({
        store: {
          ...store,
          findByTokenHash: async (hash) => {
            const record = await store.findByTokenHash(hash)
            return record && { ...record, purpose: 'password_reset' as 'signup' }
          },
        },
      })

      await expect(corrupt.verify(token)).resolves.toEqual({ valid: false, reason: 'invalid' })
    })

    it('refuses a token when a newer pending one exists, and marks it superseded', async () => {
      const { token } = await ev.issue({ userId: 'user-1', email: 'ada@example.com' })
      const markSuperseded = vi.fn(store.markSuperseded)
      const consume = vi.fn(store.consume)
      const racing = createProvider({
        store: { ...store, hasNewerPending: async () => true, markSuperseded, consume },
      })

      await expect(racing.verify(token)).resolves.toEqual({ valid: false, reason: 'superseded' })
      expect(markSuperseded).toHaveBeenCalledWith(expect.any(String), NOW.getTime())
      expect(consume).not.toHaveBeenCalled()
      await expect(ev.verify(token)).resolves.toEqual({ valid: false, reason: 'superseded' })
    })

    it('reports the state another caller left when it loses the consume race', async () => {
      const { token } = await ev.issue({ userId: 'user-1', email: 'ada@example.com' })
      const losing = createProvider({
        store: {
          ...store,
          consume: async (id, now) => {
            await store.consume(id, now) // another request wins first
            return false
          },
        },
      })

      await expect(losing.verify(token)).resolves.toEqual({ valid: false, reason: 'used' })
    })

    it('reports invalid when the record vanished before it could be consumed', async () => {
      const { token } = await ev.issue({ userId: 'user-1', email: 'ada@example.com' })
      const vanishing = createProvider({
        store: {
          ...store,
          consume: async () => {
            await store.deleteForUser('user-1', undefined, NOW.getTime())
            return false
          },
        },
      })

      await expect(vanishing.verify(token)).resolves.toEqual({ valid: false, reason: 'invalid' })
    })
  })

  describe('superseding', () => {
    it('makes an earlier link of the same user and purpose stop working', async () => {
      const typo = await ev.issue({
        userId: 'user-1',
        email: 'ada@exmaple.com',
        purpose: 'email_change',
      })
      const fixed = await ev.issue({
        userId: 'user-1',
        email: 'ada@example.com',
        purpose: 'email_change',
      })

      await expect(ev.verify(typo.token)).resolves.toEqual({ valid: false, reason: 'superseded' })
      await expect(ev.verify(fixed.token)).resolves.toEqual({
        valid: true,
        userId: 'user-1',
        email: 'ada@example.com',
        purpose: 'email_change',
      })
      // Still dead after the newer one is used.
      await expect(ev.verify(typo.token)).resolves.toEqual({ valid: false, reason: 'superseded' })
    })

    it('keeps tokens of another purpose or another user working', async () => {
      const signup = await ev.issue({ userId: 'user-1', email: 'ada@example.com' })
      const otherUser = await ev.issue({ userId: 'user-2', email: 'bo@example.com' })
      const change = await ev.issue({
        userId: 'user-1',
        email: 'ada@new.example.com',
        purpose: 'email_change',
      })

      await expect(ev.verify(signup.token)).resolves.toMatchObject({ valid: true })
      await expect(ev.verify(otherUser.token)).resolves.toMatchObject({ valid: true })
      await expect(ev.verify(change.token)).resolves.toMatchObject({ valid: true })
    })

    it('reports superseded rather than expired for a replaced token past its expiry', async () => {
      const first = await ev.issue({ userId: 'user-1', email: 'ada@example.com', ttlSeconds: 60 })
      await ev.issue({ userId: 'user-1', email: 'ada@example.com' })

      vi.setSystemTime(NOW.getTime() + 120_000)
      await expect(ev.verify(first.token)).resolves.toEqual({ valid: false, reason: 'superseded' })
    })
  })

  describe('revokeForUser', () => {
    it('revokes every purpose by default and counts the redeemable tokens', async () => {
      const signup = await ev.issue({ userId: 'user-1', email: 'ada@example.com' })
      const change = await ev.issue({
        userId: 'user-1',
        email: 'ada@new.example.com',
        purpose: 'email_change',
      })
      const other = await ev.issue({ userId: 'user-2', email: 'bo@example.com' })

      await expect(ev.revokeForUser('user-1')).resolves.toBe(2)
      await expect(ev.verify(signup.token)).resolves.toEqual({ valid: false, reason: 'invalid' })
      await expect(ev.verify(change.token)).resolves.toEqual({ valid: false, reason: 'invalid' })
      await expect(ev.verify(other.token)).resolves.toMatchObject({ valid: true })
    })

    it('revokes only the given purpose', async () => {
      const signup = await ev.issue({ userId: 'user-1', email: 'ada@example.com' })
      const change = await ev.issue({
        userId: 'user-1',
        email: 'ada@new.example.com',
        purpose: 'email_change',
      })

      await expect(ev.revokeForUser('user-1', 'email_change')).resolves.toBe(1)
      await expect(ev.verify(change.token)).resolves.toEqual({ valid: false, reason: 'invalid' })
      await expect(ev.verify(signup.token)).resolves.toMatchObject({ valid: true })
    })

    it('does not count used, superseded or expired tokens', async () => {
      const used = await ev.issue({ userId: 'user-1', email: 'ada@example.com' })
      await ev.verify(used.token)
      await ev.issue({ userId: 'user-1', email: 'ada@a.example.com', purpose: 'email_change' })
      await ev.issue({ userId: 'user-1', email: 'ada@b.example.com', purpose: 'email_change' })
      await ev.issue({
        userId: 'user-1',
        email: 'ada@c.example.com',
        purpose: 'email_change',
        ttlSeconds: 1,
      })

      vi.setSystemTime(NOW.getTime() + 1_000)
      // used signup + two superseded changes + one expired change: nothing redeemable.
      await expect(ev.revokeForUser('user-1')).resolves.toBe(0)
    })

    it('returns 0 for a user with no tokens', async () => {
      await expect(ev.revokeForUser('nobody')).resolves.toBe(0)
    })

    it('rejects a blank user id and an unknown purpose', async () => {
      await expect(ev.revokeForUser('')).rejects.toThrow(TypeError)
      await expect(ev.revokeForUser('user-1', 'everything' as 'signup')).rejects.toThrow(TypeError)
    })
  })

  describe('pruneExpired', () => {
    it('deletes expired tokens and keeps live ones', async () => {
      const shortLived = await ev.issue({
        userId: 'user-1',
        email: 'ada@example.com',
        ttlSeconds: 60,
      })
      const live = await ev.issue({ userId: 'user-2', email: 'bo@example.com' })

      vi.setSystemTime(NOW.getTime() + 60_000)
      await expect(ev.pruneExpired()).resolves.toBe(1)
      await expect(ev.verify(shortLived.token)).resolves.toEqual({
        valid: false,
        reason: 'invalid',
      })
      await expect(ev.verify(live.token)).resolves.toMatchObject({ valid: true })
      await expect(ev.pruneExpired()).resolves.toBe(0)
    })
  })

  describe('through the @molecule/api-email-verification bond', () => {
    afterEach(() => {
      unbond(BOND_TYPE)
    })

    it('serves the core convenience functions', async () => {
      setProvider(ev)

      const { token } = await issueEmailVerification({ userId: 'user-1', email: 'ada@example.com' })
      await expect(verifyEmail(token)).resolves.toMatchObject({ valid: true, userId: 'user-1' })
      await issueEmailVerification({ userId: 'user-1', email: 'ada@example.com', ttlSeconds: 1 })
      await expect(revokeEmailVerifications('user-1', 'signup')).resolves.toBe(1)
      await issueEmailVerification({ userId: 'user-2', email: 'bo@example.com', ttlSeconds: 1 })
      vi.setSystemTime(NOW.getTime() + 1_000)
      await expect(pruneExpiredEmailVerifications()).resolves.toBe(1)
    })
  })
})
