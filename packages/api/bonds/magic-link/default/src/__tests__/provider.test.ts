/**
 * Tests for the default magic-link provider on the in-memory store and on
 * stub stores, plus the round trip through the `@molecule/api-magic-link`
 * delegates.
 *
 * @module
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { unbond } from '@molecule/api-bond'
import {
  BOND_TYPE,
  isMagicLinkError,
  issueMagicLink,
  MagicLinkError,
  type MagicLinkErrorCode,
  type MagicLinkIssued,
  type MagicLinkProvider,
  setProvider,
  verifyAndConsumeMagicLink,
} from '@molecule/api-magic-link'

import { createProvider } from '../provider.js'
import { createMemoryStore } from '../stores.js'
import { hashMagicLinkToken } from '../tokens.js'
import type { MagicLinkRecord, MagicLinkStore } from '../types.js'

const NOW = new Date('2026-12-17T12:00:00.000Z')

/** A memory store that also keeps a copy of every inserted record. */
interface RecordingStore {
  store: MagicLinkStore
  inserted: MagicLinkRecord[]
}

/**
 * Creates a memory store that records what it is given.
 *
 * @returns The store and the records inserted into it.
 */
const recordingStore = (): RecordingStore => {
  const inner = createMemoryStore()
  const inserted: MagicLinkRecord[] = []
  const store: MagicLinkStore = {
    ...inner,
    async insert(record) {
      inserted.push(structuredClone(record))
      await inner.insert(record)
    },
  }
  vi.spyOn(store, 'findByTokenHash')
  vi.spyOn(store, 'consume')
  return { store, inserted }
}

/**
 * Awaits a promise expected to reject with a `MagicLinkError`.
 *
 * @param promise - The call.
 * @returns The error.
 */
const rejection = async (promise: Promise<unknown>): Promise<MagicLinkError> => {
  try {
    await promise
  } catch (error) {
    if (error instanceof MagicLinkError) return error
    throw error
  }
  throw new Error('expected a MagicLinkError rejection')
}

/**
 * Builds a stored record for stub stores.
 *
 * @param token - The token whose hash the record holds.
 * @param overrides - Fields to change.
 * @returns The record.
 */
const storedRecord = (
  token: string,
  overrides: Partial<MagicLinkRecord> = {},
): MagicLinkRecord => ({
  id: 'stub-link',
  tokenHash: hashMagicLinkToken(token),
  email: 'ada@example.com',
  userId: null,
  redirectTo: null,
  metadata: null,
  expiresAt: new Date(NOW.getTime() + 900_000),
  usedAt: null,
  createdAt: NOW,
  ...overrides,
})

/**
 * Creates a stub store whose reads return the given records in order.
 *
 * @param reads - What each `findByTokenHash` call returns.
 * @param consumed - What `consume` returns.
 * @returns The stub store.
 */
const stubStore = (reads: (MagicLinkRecord | null)[], consumed = false): MagicLinkStore => {
  const findByTokenHash = vi.fn<MagicLinkStore['findByTokenHash']>()
  for (const read of reads) findByTokenHash.mockResolvedValueOnce(read)
  return {
    insert: vi.fn<MagicLinkStore['insert']>().mockResolvedValue(undefined),
    findByTokenHash,
    consume: vi.fn<MagicLinkStore['consume']>().mockResolvedValue(consumed),
    deleteUnusedForEmail: vi.fn<MagicLinkStore['deleteUnusedForEmail']>().mockResolvedValue(0),
    deleteExpired: vi.fn<MagicLinkStore['deleteExpired']>().mockResolvedValue(0),
  }
}

const A_TOKEN = 'A'.repeat(43)

describe('default magic-link provider', () => {
  let recording: RecordingStore
  let magicLinks: MagicLinkProvider

  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(NOW)
    recording = recordingStore()
    magicLinks = createProvider({ store: recording.store })
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it("is named 'default'", () => {
    expect(magicLinks.name).toBe('default')
  })

  describe('issue', () => {
    it('issues a 256-bit base64url token for the normalized address, 15 minutes by default', async () => {
      const issued = await magicLinks.issue({ email: '  Ada@Example.COM ' })

      expect(issued.id).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
      )
      expect(issued.token).toMatch(/^[A-Za-z0-9_-]{43}$/)
      expect(Buffer.from(issued.token, 'base64url')).toHaveLength(32)
      expect(issued.email).toBe('ada@example.com')
      expect(issued.expiresAt).toBe('2026-12-17T12:15:00.000Z')
    })

    it('stores only the SHA-256 hash of the token', async () => {
      const issued = await magicLinks.issue({ email: 'ada@example.com', metadata: { a: 1 } })
      const [stored] = recording.inserted

      expect(recording.inserted).toHaveLength(1)
      expect(stored.tokenHash).toBe(hashMagicLinkToken(issued.token))
      expect(JSON.stringify(stored)).not.toContain(issued.token)
      expect(stored).toEqual({
        id: issued.id,
        tokenHash: hashMagicLinkToken(issued.token),
        email: 'ada@example.com',
        userId: null,
        redirectTo: null,
        metadata: { a: 1 },
        expiresAt: new Date('2026-12-17T12:15:00.000Z'),
        usedAt: null,
        createdAt: NOW,
      })
    })

    it('hides the token from JSON and spreads but keeps it readable', async () => {
      const issued = await magicLinks.issue({ email: 'ada@example.com' })

      expect(typeof issued.token).toBe('string')
      expect(JSON.stringify(issued)).not.toContain(issued.token)
      expect({ ...issued }).not.toHaveProperty('token')
    })

    it('issues a different token every time', async () => {
      const first = await magicLinks.issue({ email: 'ada@example.com' })
      const second = await magicLinks.issue({ email: 'ada@example.com' })

      expect(first.token).not.toBe(second.token)
      expect(first.id).not.toBe(second.id)
    })

    it('honors ttlSeconds and caps it at one hour', async () => {
      const short = await magicLinks.issue({ email: 'ada@example.com', ttlSeconds: 60 })
      const capped = await magicLinks.issue({ email: 'ada@example.com', ttlSeconds: 86_400 })

      expect(short.expiresAt).toBe('2026-12-17T12:01:00.000Z')
      expect(capped.expiresAt).toBe('2026-12-17T13:00:00.000Z')
    })

    it('uses the configured default lifetime', async () => {
      const provider = createProvider({ store: createMemoryStore(), defaultTtlSeconds: 300 })

      await expect(provider.issue({ email: 'ada@example.com' })).resolves.toMatchObject({
        expiresAt: '2026-12-17T12:05:00.000Z',
      })
    })

    it('treats null and empty optional fields as absent', async () => {
      await magicLinks.issue({
        email: 'ada@example.com',
        redirectTo: '',
        // @ts-expect-error -- JavaScript callers can pass null.
        userId: null,
        // @ts-expect-error -- JavaScript callers can pass null.
        metadata: null,
        // @ts-expect-error -- JavaScript callers can pass null.
        ttlSeconds: null,
      })

      expect(recording.inserted[0]).toMatchObject({
        userId: null,
        redirectTo: null,
        metadata: null,
        expiresAt: new Date('2026-12-17T12:15:00.000Z'),
      })
    })

    it('stores a JSON copy of metadata', async () => {
      const nested = { list: [1, 2] }
      const metadata: Record<string, unknown> = {
        plan: 'pro',
        at: new Date('2026-01-01T00:00:00.000Z'),
        dropped: undefined,
        nested,
      }
      await magicLinks.issue({ email: 'ada@example.com', metadata })
      nested.list.push(3)

      expect(recording.inserted[0].metadata).toEqual({
        plan: 'pro',
        at: '2026-01-01T00:00:00.000Z',
        nested: { list: [1, 2] },
      })
    })

    const circular: Record<string, unknown> = {}
    circular.self = circular

    it.each<[string, Record<string, unknown>, MagicLinkErrorCode]>([
      ['an invalid email', { email: 'not-an-email' }, 'invalid_email'],
      ['a missing email', {}, 'invalid_email'],
      ['a second recipient', { email: 'a@example.com,b@evil.com' }, 'invalid_email'],
      [
        'an open redirect',
        { email: 'a@example.com', redirectTo: '//evil.com' },
        'invalid_redirect',
      ],
      [
        'an absolute redirect',
        { email: 'a@example.com', redirectTo: 'https://evil.com' },
        'invalid_redirect',
      ],
      ['a zero ttl', { email: 'a@example.com', ttlSeconds: 0 }, 'invalid_ttl'],
      ['a string ttl', { email: 'a@example.com', ttlSeconds: '900' }, 'invalid_ttl'],
      ['a numeric userId', { email: 'a@example.com', userId: 42 }, 'invalid_input'],
      ['an empty userId', { email: 'a@example.com', userId: '' }, 'invalid_input'],
      ['a long userId', { email: 'a@example.com', userId: 'u'.repeat(256) }, 'invalid_input'],
      ['a userId with a newline', { email: 'a@example.com', userId: 'u\n1' }, 'invalid_input'],
      ['array metadata', { email: 'a@example.com', metadata: [1] }, 'invalid_input'],
      ['Date metadata', { email: 'a@example.com', metadata: new Date() }, 'invalid_input'],
      ['circular metadata', { email: 'a@example.com', metadata: circular }, 'invalid_input'],
      ['BigInt metadata', { email: 'a@example.com', metadata: { n: 1n } }, 'invalid_input'],
      [
        'oversized metadata',
        { email: 'a@example.com', metadata: { s: 'x'.repeat(16_384) } },
        'invalid_input',
      ],
      [
        'metadata whose toJSON is not an object',
        { email: 'a@example.com', metadata: { toJSON: () => 'x' } },
        'invalid_input',
      ],
    ])('refuses %s and stores nothing', async (_label, params, code) => {
      // @ts-expect-error -- deliberately invalid input from a JavaScript caller.
      const error = await rejection(magicLinks.issue(params))

      expect(isMagicLinkError(error, code)).toBe(true)
      expect(error.statusCode).toBe(400)
      expect(recording.inserted).toHaveLength(0)
    })

    it('keeps the JSON error as the cause of a circular-metadata refusal', async () => {
      const error = await rejection(
        magicLinks.issue({ email: 'a@example.com', metadata: circular }),
      )

      expect(error.cause).toBeInstanceOf(TypeError)
    })

    it.each([
      ['undefined', undefined],
      ['a string', 'ada@example.com'],
      ['an array', [{ email: 'ada@example.com' }]],
    ])('refuses %s instead of an object', async (_label, params) => {
      // @ts-expect-error -- deliberately invalid input from a JavaScript caller.
      const error = await rejection(magicLinks.issue(params))

      expect(isMagicLinkError(error, 'invalid_input')).toBe(true)
    })

    it('passes store failures through', async () => {
      const store = stubStore([])
      vi.mocked(store.insert).mockRejectedValueOnce(new Error('disk full'))

      await expect(createProvider({ store }).issue({ email: 'a@example.com' })).rejects.toThrow(
        'disk full',
      )
    })
  })

  describe('verifyAndConsume', () => {
    it('verifies once and returns everything given to issue()', async () => {
      const issued = await magicLinks.issue({
        email: 'Ada@Example.com',
        userId: 'user-1',
        redirectTo: '/settings?tab=billing',
        metadata: { plan: 'pro' },
      })

      await expect(magicLinks.verifyAndConsume(issued.token)).resolves.toEqual({
        valid: true,
        id: issued.id,
        email: 'ada@example.com',
        userId: 'user-1',
        redirectTo: '/settings?tab=billing',
        metadata: { plan: 'pro' },
      })
    })

    it('leaves optional fields out of a result when none were given', async () => {
      const issued = await magicLinks.issue({ email: 'ada@example.com' })

      await expect(magicLinks.verifyAndConsume(issued.token)).resolves.toStrictEqual({
        valid: true,
        id: issued.id,
        email: 'ada@example.com',
      })
    })

    it("answers 'used' to every repeat of a consumed token", async () => {
      const issued = await magicLinks.issue({ email: 'ada@example.com' })
      await magicLinks.verifyAndConsume(issued.token)

      for (let attempt = 0; attempt < 3; attempt++) {
        await expect(magicLinks.verifyAndConsume(issued.token)).resolves.toEqual({
          valid: false,
          reason: 'used',
        })
      }
    })

    it('lets exactly one of many concurrent calls consume a token', async () => {
      const issued = await magicLinks.issue({ email: 'ada@example.com' })

      const results = await Promise.all(
        Array.from({ length: 10 }, () => magicLinks.verifyAndConsume(issued.token)),
      )

      expect(results.filter((result) => result.valid)).toHaveLength(1)
      expect(results.filter((result) => !result.valid)).toEqual(
        Array.from({ length: 9 }, () => ({ valid: false, reason: 'used' })),
      )
    })

    it("answers 'expired' from the expiry instant on, without consuming", async () => {
      const issued = await magicLinks.issue({ email: 'ada@example.com', ttlSeconds: 60 })

      vi.setSystemTime(new Date(NOW.getTime() + 60_000))
      await expect(magicLinks.verifyAndConsume(issued.token)).resolves.toEqual({
        valid: false,
        reason: 'expired',
      })
      expect(recording.store.consume).not.toHaveBeenCalled()
    })

    it('verifies just before expiry', async () => {
      const issued = await magicLinks.issue({ email: 'ada@example.com', ttlSeconds: 60 })

      vi.setSystemTime(new Date(NOW.getTime() + 59_999))
      await expect(magicLinks.verifyAndConsume(issued.token)).resolves.toMatchObject({
        valid: true,
      })
    })

    it("keeps answering 'used' after a consumed token expires", async () => {
      const issued = await magicLinks.issue({ email: 'ada@example.com', ttlSeconds: 60 })
      await magicLinks.verifyAndConsume(issued.token)

      vi.setSystemTime(new Date(NOW.getTime() + 120_000))
      await expect(magicLinks.verifyAndConsume(issued.token)).resolves.toEqual({
        valid: false,
        reason: 'used',
      })
    })

    it("answers 'invalid' for a well-formed token that was never issued", async () => {
      await magicLinks.issue({ email: 'ada@example.com' })

      await expect(magicLinks.verifyAndConsume(A_TOKEN)).resolves.toEqual({
        valid: false,
        reason: 'invalid',
      })
    })

    it.each([
      ['undefined', undefined],
      ['a number', 12345],
      ['an object', { token: A_TOKEN }],
      ['an empty string', ''],
      ['a short token', 'A'.repeat(42)],
      ['a token with padding', `${'A'.repeat(42)}=`],
      ['a token with whitespace', ` ${'A'.repeat(42)}`],
      ['an SQL payload', "' OR 1=1 --"],
    ])("answers 'invalid' to %s without touching the store", async (_label, token) => {
      // @ts-expect-error -- deliberately invalid input from a request body.
      await expect(magicLinks.verifyAndConsume(token)).resolves.toEqual({
        valid: false,
        reason: 'invalid',
      })
      expect(recording.store.findByTokenHash).not.toHaveBeenCalled()
    })

    it('refuses a token whose stored hash does not match exactly', async () => {
      const store = stubStore([
        storedRecord(A_TOKEN, { tokenHash: hashMagicLinkToken(A_TOKEN).toUpperCase() }),
      ])

      await expect(createProvider({ store }).verifyAndConsume(A_TOKEN)).resolves.toEqual({
        valid: false,
        reason: 'invalid',
      })
      expect(store.consume).not.toHaveBeenCalled()
    })

    it.each<[string, MagicLinkRecord | null, string]>([
      ['revoked meanwhile', null, 'invalid'],
      ['consumed meanwhile', storedRecord(A_TOKEN, { usedAt: NOW }), 'used'],
      ['expired meanwhile', storedRecord(A_TOKEN, { expiresAt: NOW }), 'expired'],
      ['refused by the store for no visible reason', storedRecord(A_TOKEN), 'invalid'],
    ])('reports a lost consume race when the link was %s', async (_label, reread, reason) => {
      const store = stubStore([storedRecord(A_TOKEN), reread], false)

      await expect(createProvider({ store }).verifyAndConsume(A_TOKEN)).resolves.toEqual({
        valid: false,
        reason,
      })
      expect(store.consume).toHaveBeenCalledWith('stub-link', NOW)
    })

    it('drops a stored redirect that is not a safe same-origin path', async () => {
      const store = stubStore([storedRecord(A_TOKEN, { redirectTo: '//evil.com' })], true)

      await expect(createProvider({ store }).verifyAndConsume(A_TOKEN)).resolves.toStrictEqual({
        valid: true,
        id: 'stub-link',
        email: 'ada@example.com',
      })
    })
  })

  describe('revokeForEmail', () => {
    it('revokes the unused links of the normalized address only', async () => {
      const first = await magicLinks.issue({ email: 'ada@example.com' })
      const second = await magicLinks.issue({ email: 'ada@example.com' })
      const used = await magicLinks.issue({ email: 'ada@example.com' })
      const other = await magicLinks.issue({ email: 'grace@example.com' })
      await magicLinks.verifyAndConsume(used.token)

      await expect(magicLinks.revokeForEmail('  ADA@example.com ')).resolves.toBe(2)

      for (const revoked of [first, second]) {
        await expect(magicLinks.verifyAndConsume(revoked.token)).resolves.toEqual({
          valid: false,
          reason: 'invalid',
        })
      }
      await expect(magicLinks.verifyAndConsume(used.token)).resolves.toEqual({
        valid: false,
        reason: 'used',
      })
      await expect(magicLinks.verifyAndConsume(other.token)).resolves.toMatchObject({ valid: true })
    })

    it('refuses an invalid address', async () => {
      expect(
        isMagicLinkError(await rejection(magicLinks.revokeForEmail('nope')), 'invalid_email'),
      ).toBe(true)
    })
  })

  describe('pruneExpired', () => {
    it('deletes expired links, used or not, and keeps live ones', async () => {
      const short = await magicLinks.issue({ email: 'ada@example.com', ttlSeconds: 60 })
      const shortUsed = await magicLinks.issue({ email: 'ada@example.com', ttlSeconds: 60 })
      const live = await magicLinks.issue({ email: 'ada@example.com', ttlSeconds: 3600 })
      await magicLinks.verifyAndConsume(shortUsed.token)

      vi.setSystemTime(new Date(NOW.getTime() + 60_000))
      await expect(magicLinks.pruneExpired()).resolves.toBe(2)
      await expect(magicLinks.pruneExpired()).resolves.toBe(0)

      await expect(magicLinks.verifyAndConsume(short.token)).resolves.toEqual({
        valid: false,
        reason: 'invalid',
      })
      await expect(magicLinks.verifyAndConsume(shortUsed.token)).resolves.toEqual({
        valid: false,
        reason: 'invalid',
      })
      await expect(magicLinks.verifyAndConsume(live.token)).resolves.toMatchObject({ valid: true })
    })
  })

  describe('createProvider config', () => {
    it.each([0, 3601, 1.5, Number.NaN, '900'])('refuses defaultTtlSeconds %s', (value) => {
      expect(() =>
        // @ts-expect-error -- deliberately invalid config from a JavaScript caller.
        createProvider({ store: createMemoryStore(), defaultTtlSeconds: value }),
      ).toThrow('createProvider(): defaultTtlSeconds must be a whole number from 1 to 3600.')
    })

    it('accepts the full range of defaultTtlSeconds', () => {
      expect(createProvider({ store: createMemoryStore(), defaultTtlSeconds: 1 }).name).toBe(
        'default',
      )
      expect(createProvider({ store: createMemoryStore(), defaultTtlSeconds: 3600 }).name).toBe(
        'default',
      )
    })
  })
})

describe('default magic-link provider through @molecule/api-magic-link', () => {
  beforeEach(() => {
    unbond(BOND_TYPE)
    setProvider(createProvider({ store: createMemoryStore() }))
  })

  it('issues through the delegate, keeps the token out of the response, and verifies once', async () => {
    const issued: MagicLinkIssued = await issueMagicLink({
      email: 'ada@example.com',
      redirectTo: '/welcome',
    })
    const responseBody = JSON.stringify(issued)

    expect(responseBody).not.toContain(issued.token)
    expect(JSON.parse(responseBody)).toEqual({
      id: issued.id,
      email: 'ada@example.com',
      expiresAt: issued.expiresAt,
    })
    await expect(verifyAndConsumeMagicLink(issued.token)).resolves.toEqual({
      valid: true,
      id: issued.id,
      email: 'ada@example.com',
      redirectTo: '/welcome',
    })
    await expect(verifyAndConsumeMagicLink(issued.token)).resolves.toEqual({
      valid: false,
      reason: 'used',
    })
  })
})
