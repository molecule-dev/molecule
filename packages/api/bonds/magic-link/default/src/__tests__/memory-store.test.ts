/**
 * Tests for the in-memory magic-link store.
 *
 * @module
 */

import { afterEach, describe, expect, it, vi } from 'vitest'

import { createMemoryStore } from '../stores.js'
import { hashMagicLinkToken } from '../tokens.js'
import type { MagicLinkRecord } from '../types.js'

const NOW = new Date('2026-12-17T12:00:00.000Z')

let sequence = 0

/**
 * Builds a record that expires 15 minutes after {@link NOW}.
 *
 * @param overrides - Fields to change.
 * @returns The record.
 */
const record = (overrides: Partial<MagicLinkRecord> = {}): MagicLinkRecord => {
  sequence++
  return {
    id: `link-${sequence}`,
    tokenHash: hashMagicLinkToken(`token-${sequence}`),
    email: 'ada@example.com',
    userId: null,
    redirectTo: null,
    metadata: null,
    expiresAt: new Date(NOW.getTime() + 900_000),
    usedAt: null,
    createdAt: NOW,
    ...overrides,
  }
}

describe('createMemoryStore', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('stores and finds a record by token hash, returning copies', async () => {
    const store = createMemoryStore()
    const stored = record({ metadata: { plan: 'pro' }, userId: 'user-1', redirectTo: '/home' })
    await store.insert(stored)

    const found = await store.findByTokenHash(stored.tokenHash)
    expect(found).toEqual(stored)
    expect(found).not.toBe(stored)
    if (found === null || found.metadata === null) throw new Error('expected the stored record')

    found.metadata.plan = 'free'
    found.expiresAt.setTime(0)
    stored.email = 'changed@example.com'
    await expect(store.findByTokenHash(stored.tokenHash)).resolves.toMatchObject({
      email: 'ada@example.com',
      metadata: { plan: 'pro' },
      expiresAt: new Date(NOW.getTime() + 900_000),
    })
  })

  it('returns null for an unknown hash', async () => {
    await expect(createMemoryStore().findByTokenHash(hashMagicLinkToken('x'))).resolves.toBeNull()
  })

  it('refuses a duplicate id or token hash', async () => {
    const store = createMemoryStore()
    const first = record()
    await store.insert(first)

    await expect(store.insert({ ...record(), id: first.id })).rejects.toThrow(/duplicate/)
    await expect(store.insert({ ...record(), tokenHash: first.tokenHash })).rejects.toThrow(
      /duplicate/,
    )
  })

  it('consumes an unused, unexpired record exactly once', async () => {
    const store = createMemoryStore()
    const stored = record()
    await store.insert(stored)

    const results = await Promise.all([
      store.consume(stored.id, NOW),
      store.consume(stored.id, NOW),
      store.consume(stored.id, NOW),
    ])

    expect(results.filter(Boolean)).toHaveLength(1)
    await expect(store.findByTokenHash(stored.tokenHash)).resolves.toMatchObject({ usedAt: NOW })
  })

  it('does not consume an expired or unknown record', async () => {
    const store = createMemoryStore()
    const stored = record()
    await store.insert(stored)

    await expect(store.consume(stored.id, stored.expiresAt)).resolves.toBe(false)
    await expect(store.consume('missing', NOW)).resolves.toBe(false)
    await expect(store.findByTokenHash(stored.tokenHash)).resolves.toMatchObject({ usedAt: null })
  })

  it('deletes only the unused records of one address', async () => {
    const store = createMemoryStore()
    const live = record()
    const expired = record({ expiresAt: new Date(NOW.getTime() - 1) })
    const used = record()
    const other = record({ email: 'grace@example.com' })
    for (const each of [live, expired, used, other]) await store.insert(each)
    await store.consume(used.id, NOW)

    await expect(store.deleteUnusedForEmail('ada@example.com')).resolves.toBe(2)

    await expect(store.findByTokenHash(live.tokenHash)).resolves.toBeNull()
    await expect(store.findByTokenHash(expired.tokenHash)).resolves.toBeNull()
    await expect(store.findByTokenHash(used.tokenHash)).resolves.not.toBeNull()
    await expect(store.findByTokenHash(other.tokenHash)).resolves.not.toBeNull()
    await expect(store.deleteUnusedForEmail('ada@example.com')).resolves.toBe(0)
  })

  it('deletes every record expiring at or before the cut-off, used or not', async () => {
    const store = createMemoryStore()
    const expired = record({ expiresAt: new Date(NOW.getTime() - 1) })
    const expiringNow = record({ expiresAt: NOW })
    const usedExpired = record({
      expiresAt: new Date(NOW.getTime() - 1),
      usedAt: new Date(NOW.getTime() - 5),
    })
    const live = record()
    for (const each of [expired, expiringNow, usedExpired, live]) await store.insert(each)

    await expect(store.deleteExpired(NOW)).resolves.toBe(3)
    await expect(store.findByTokenHash(live.tokenHash)).resolves.not.toBeNull()
    await expect(store.deleteExpired(NOW)).resolves.toBe(0)
  })

  it('at the limit drops expired records, then used ones, then the oldest', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(NOW)
    const store = createMemoryStore({ maxEntries: 3 })
    const oldest = record()
    const used = record()
    const expired = record({ expiresAt: new Date(NOW.getTime() - 1) })
    for (const each of [oldest, used, expired]) await store.insert(each)
    await store.consume(used.id, NOW)

    const fourth = record()
    await store.insert(fourth)
    await expect(store.findByTokenHash(expired.tokenHash)).resolves.toBeNull()
    await expect(store.findByTokenHash(used.tokenHash)).resolves.not.toBeNull()

    const fifth = record()
    await store.insert(fifth)
    await expect(store.findByTokenHash(used.tokenHash)).resolves.toBeNull()
    await expect(store.findByTokenHash(oldest.tokenHash)).resolves.not.toBeNull()

    const sixth = record()
    await store.insert(sixth)
    await expect(store.findByTokenHash(oldest.tokenHash)).resolves.toBeNull()
    for (const kept of [fourth, fifth, sixth]) {
      await expect(store.findByTokenHash(kept.tokenHash)).resolves.not.toBeNull()
    }
  })

  it.each([0, -1, 1.5, 1_000_001, Number.NaN])('refuses maxEntries %s', (maxEntries) => {
    expect(() => createMemoryStore({ maxEntries })).toThrow(
      'createMemoryStore(): maxEntries must be a whole number from 1 to 1000000.',
    )
  })
})
