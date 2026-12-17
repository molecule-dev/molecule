/**
 * The behaviour every `EmailVerificationStore` must have, as a reusable suite.
 * Run against the in-memory store and the database store on real SQLite and
 * PostgreSQL, so both stores provably behave the same.
 *
 * @module
 */

import { createHash, randomUUID } from 'node:crypto'

import { beforeEach, describe, expect, it } from 'vitest'

import type { EmailVerificationStore, StoredEmailVerification } from '../types.js'

/** A realistic epoch-millisecond base time. */
export const T0 = 1_765_000_000_000

/**
 * Builds a pending record with a unique id and token hash.
 *
 * @param overrides - Fields to change.
 * @returns The record.
 */
export const makeRecord = (
  overrides: Partial<StoredEmailVerification> = {},
): StoredEmailVerification => ({
  id: randomUUID(),
  userId: 'user-1',
  email: 'ada@example.com',
  purpose: 'signup',
  tokenHash: createHash('sha256').update(randomUUID()).digest('hex'),
  createdAt: T0,
  expiresAt: T0 + 60_000,
  usedAt: null,
  supersededAt: null,
  ...overrides,
})

/**
 * Registers the store contract suite.
 *
 * @param label - The store under test.
 * @param makeStore - Returns an EMPTY store before each test.
 */
export function describeStoreContract(
  label: string,
  makeStore: () => Promise<EmailVerificationStore>,
): void {
  describe(`${label} store contract`, () => {
    let store: EmailVerificationStore

    beforeEach(async () => {
      store = await makeStore()
    })

    it('round-trips every field of an inserted record', async () => {
      const record = makeRecord({ email: 'Ada.Lovelace+test@Example.COM', purpose: 'email_change' })
      await store.insertAndSupersede(record)

      await expect(store.findByTokenHash(record.tokenHash)).resolves.toEqual(record)
    })

    it('returns null for an unknown token hash', async () => {
      await store.insertAndSupersede(makeRecord())
      await expect(store.findByTokenHash('0'.repeat(64))).resolves.toBeNull()
    })

    it('refuses a second record with the same token hash', async () => {
      const first = makeRecord()
      await store.insertAndSupersede(first)

      await expect(
        store.insertAndSupersede(makeRecord({ tokenHash: first.tokenHash, userId: 'user-2' })),
      ).rejects.toThrow()
      await expect(store.findByTokenHash(first.tokenHash)).resolves.toEqual(first)
    })

    it('supersedes only pending records of the same user and purpose, at the new createdAt', async () => {
      // Not pending, so inserting them supersedes nothing and they are never superseded.
      const used = makeRecord({ createdAt: T0 - 20, usedAt: T0 - 5 })
      const alreadySuperseded = makeRecord({ createdAt: T0 - 10, supersededAt: T0 - 7 })
      const older = makeRecord({ createdAt: T0 })
      const otherPurpose = makeRecord({ purpose: 'email_change', createdAt: T0 })
      const otherUser = makeRecord({ userId: 'user-2', createdAt: T0 })
      for (const record of [used, alreadySuperseded, older, otherPurpose, otherUser]) {
        await store.insertAndSupersede(record)
      }
      await expect(store.findByTokenHash(older.tokenHash)).resolves.toEqual(older)

      const newer = makeRecord({ createdAt: T0 + 1_000 })
      await store.insertAndSupersede(newer)

      await expect(store.findByTokenHash(older.tokenHash)).resolves.toEqual({
        ...older,
        supersededAt: T0 + 1_000,
      })
      await expect(store.findByTokenHash(otherPurpose.tokenHash)).resolves.toEqual(otherPurpose)
      await expect(store.findByTokenHash(otherUser.tokenHash)).resolves.toEqual(otherUser)
      await expect(store.findByTokenHash(used.tokenHash)).resolves.toEqual(used)
      await expect(store.findByTokenHash(alreadySuperseded.tokenHash)).resolves.toEqual(
        alreadySuperseded,
      )
      await expect(store.findByTokenHash(newer.tokenHash)).resolves.toEqual(newer)
    })

    it('stamps superseded records with the superseding record createdAt', async () => {
      const first = makeRecord({ createdAt: T0 })
      const second = makeRecord({ createdAt: T0 + 2_500 })
      await store.insertAndSupersede(first)
      await store.insertAndSupersede(second)

      await expect(store.findByTokenHash(first.tokenHash)).resolves.toEqual({
        ...first,
        supersededAt: T0 + 2_500,
      })
    })

    describe('consume', () => {
      it('consumes a pending, unexpired record exactly once', async () => {
        const record = makeRecord()
        await store.insertAndSupersede(record)

        await expect(store.consume(record.id, T0 + 10)).resolves.toBe(true)
        await expect(store.consume(record.id, T0 + 11)).resolves.toBe(false)
        await expect(store.findByTokenHash(record.tokenHash)).resolves.toEqual({
          ...record,
          usedAt: T0 + 10,
        })
      })

      it('lets exactly one of many concurrent calls win', async () => {
        const record = makeRecord()
        await store.insertAndSupersede(record)

        const results = await Promise.all(
          Array.from({ length: 10 }, () => store.consume(record.id, T0 + 10)),
        )
        expect(results.filter(Boolean)).toHaveLength(1)
      })

      it('refuses a record at or after its expiry', async () => {
        const record = makeRecord({ expiresAt: T0 + 100 })
        await store.insertAndSupersede(record)

        await expect(store.consume(record.id, T0 + 100)).resolves.toBe(false)
        await expect(store.findByTokenHash(record.tokenHash)).resolves.toEqual(record)
      })

      it('accepts a record one millisecond before its expiry', async () => {
        const record = makeRecord({ expiresAt: T0 + 100 })
        await store.insertAndSupersede(record)

        await expect(store.consume(record.id, T0 + 99)).resolves.toBe(true)
      })

      it('refuses a superseded record', async () => {
        const first = makeRecord({ createdAt: T0 })
        await store.insertAndSupersede(first)
        await store.insertAndSupersede(makeRecord({ createdAt: T0 + 1 }))

        await expect(store.consume(first.id, T0 + 10)).resolves.toBe(false)
      })

      it('refuses an unknown id', async () => {
        await expect(store.consume(randomUUID(), T0)).resolves.toBe(false)
      })
    })

    describe('markSuperseded', () => {
      it('marks a pending record superseded', async () => {
        const record = makeRecord()
        await store.insertAndSupersede(record)
        await store.markSuperseded(record.id, T0 + 3)

        await expect(store.findByTokenHash(record.tokenHash)).resolves.toEqual({
          ...record,
          supersededAt: T0 + 3,
        })
        await expect(store.consume(record.id, T0 + 4)).resolves.toBe(false)
      })

      it('leaves a used record unchanged', async () => {
        const record = makeRecord()
        await store.insertAndSupersede(record)
        await store.consume(record.id, T0 + 1)
        await store.markSuperseded(record.id, T0 + 3)

        await expect(store.findByTokenHash(record.tokenHash)).resolves.toEqual({
          ...record,
          usedAt: T0 + 1,
        })
      })

      it('ignores an unknown id', async () => {
        await expect(store.markSuperseded(randomUUID(), T0)).resolves.toBeUndefined()
      })
    })

    describe('hasNewerPending', () => {
      it('reports a pending record of the same user and purpose issued later', async () => {
        const stored = makeRecord({ createdAt: T0 + 500 })
        await store.insertAndSupersede(stored)

        await expect(store.hasNewerPending(makeRecord({ createdAt: T0 }))).resolves.toBe(true)
        await expect(store.hasNewerPending(makeRecord({ createdAt: T0 + 501 }))).resolves.toBe(
          false,
        )
        await expect(store.hasNewerPending(stored)).resolves.toBe(false)
      })

      it('breaks a createdAt tie by the greater id', async () => {
        const stored = makeRecord({
          id: '55555555-5555-4555-8555-555555555555',
          createdAt: T0,
        })
        await store.insertAndSupersede(stored)

        const lowerId = makeRecord({ id: '11111111-1111-4111-8111-111111111111', createdAt: T0 })
        const higherId = makeRecord({ id: '99999999-9999-4999-8999-999999999999', createdAt: T0 })
        await expect(store.hasNewerPending(lowerId)).resolves.toBe(true)
        await expect(store.hasNewerPending(higherId)).resolves.toBe(false)
      })

      it('ignores newer records that are used, superseded, of another purpose or another user', async () => {
        const used = makeRecord({ createdAt: T0 + 100 })
        await store.insertAndSupersede(used)
        await store.consume(used.id, T0 + 101)
        await store.insertAndSupersede(makeRecord({ createdAt: T0 + 200, supersededAt: T0 + 201 }))
        await store.insertAndSupersede(makeRecord({ createdAt: T0 + 300, purpose: 'email_change' }))
        await store.insertAndSupersede(makeRecord({ createdAt: T0 + 400, userId: 'user-2' }))

        await expect(store.hasNewerPending(makeRecord({ createdAt: T0 }))).resolves.toBe(false)
      })
    })

    describe('deleteForUser', () => {
      it('deletes every record of the user and counts only the still-redeemable ones', async () => {
        const pending = makeRecord({ purpose: 'email_change', createdAt: T0 })
        const used = makeRecord({ createdAt: T0 })
        const expired = makeRecord({
          purpose: 'email_change',
          createdAt: T0 - 10,
          expiresAt: T0 + 5,
        })
        const other = makeRecord({ userId: 'user-2' })
        await store.insertAndSupersede(expired)
        await store.insertAndSupersede(pending)
        await store.insertAndSupersede(used)
        await store.consume(used.id, T0 + 1)
        await store.insertAndSupersede(other)

        // `expired` was superseded by `pending`; `used` is used: only `pending` counts.
        await expect(store.deleteForUser('user-1', undefined, T0 + 10)).resolves.toBe(1)
        for (const record of [pending, used, expired]) {
          await expect(store.findByTokenHash(record.tokenHash)).resolves.toBeNull()
        }
        await expect(store.findByTokenHash(other.tokenHash)).resolves.toEqual(other)
      })

      it('does not count a pending record that has expired', async () => {
        await store.insertAndSupersede(makeRecord({ expiresAt: T0 + 5 }))
        await expect(store.deleteForUser('user-1', undefined, T0 + 5)).resolves.toBe(0)
      })

      it('limits deletion to one purpose when given', async () => {
        const signup = makeRecord({ purpose: 'signup' })
        const change = makeRecord({ purpose: 'email_change' })
        await store.insertAndSupersede(signup)
        await store.insertAndSupersede(change)

        await expect(store.deleteForUser('user-1', 'email_change', T0)).resolves.toBe(1)
        await expect(store.findByTokenHash(change.tokenHash)).resolves.toBeNull()
        await expect(store.findByTokenHash(signup.tokenHash)).resolves.toEqual(signup)
      })

      it('returns 0 for a user with no records', async () => {
        await expect(store.deleteForUser('nobody', undefined, T0)).resolves.toBe(0)
      })
    })

    describe('deleteExpired', () => {
      it('deletes records at or past expiry, used or not, and keeps the rest', async () => {
        const expiredPending = makeRecord({ userId: 'a', expiresAt: T0 + 10 })
        const expiredUsed = makeRecord({ userId: 'b', expiresAt: T0 + 20 })
        const live = makeRecord({ userId: 'c', expiresAt: T0 + 21 })
        await store.insertAndSupersede(expiredPending)
        await store.insertAndSupersede(expiredUsed)
        await store.consume(expiredUsed.id, T0 + 1)
        await store.insertAndSupersede(live)

        await expect(store.deleteExpired(T0 + 20)).resolves.toBe(2)
        await expect(store.findByTokenHash(expiredPending.tokenHash)).resolves.toBeNull()
        await expect(store.findByTokenHash(expiredUsed.tokenHash)).resolves.toBeNull()
        await expect(store.findByTokenHash(live.tokenHash)).resolves.toEqual(live)
        await expect(store.deleteExpired(T0 + 20)).resolves.toBe(0)
      })
    })
  })
}
