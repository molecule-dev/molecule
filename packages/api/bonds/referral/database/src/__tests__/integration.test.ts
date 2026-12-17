/**
 * Integration tests: the shipped `__setup__/referral.sql` and every provider
 * method against real databases — SQLite (`@molecule/api-database-sqlite`) and
 * Postgres (`@molecule/api-database-pglite`) — through `@molecule/api-database`,
 * including concurrent signups racing for the last uses of a code.
 *
 * @module
 */

import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import {
  create as insertRow,
  type DatabasePool,
  type DataStore,
  findById,
  query,
  setPool,
  setStore,
  updateById,
} from '@molecule/api-database'
import {
  createMigrator as createPgliteMigrator,
  createPool as createPglitePool,
  createStore as createPgliteStore,
} from '@molecule/api-database-pglite'
import {
  createMigrator as createSqliteMigrator,
  createPool as createSqlitePool,
  createStore as createSqliteStore,
} from '@molecule/api-database-sqlite'
import { type ReferralCode, ReferralError } from '@molecule/api-referral'

import { createProvider } from '../provider.js'

const SETUP_DIR = fileURLToPath(new URL('../__setup__', import.meta.url))

/** A real database the provider runs against. */
interface Backend {
  name: string
  start(): Promise<{ pool: DatabasePool; store: DataStore }>
}

const backends: Backend[] = [
  {
    name: 'SQLite',
    async start() {
      // One in-memory database shared by the migrator and the pool.
      process.env.SQLITE_PATH = ':memory:'
      const pool = createSqlitePool()
      await createSqliteMigrator(SETUP_DIR, { namespace: 'referral' })()
      return { pool, store: createSqliteStore(pool) }
    },
  },
  {
    name: 'Postgres (PGlite)',
    async start() {
      const pool = createPglitePool({ dataDir: 'memory://' })
      await createPgliteMigrator(SETUP_DIR, pool)()
      return { pool, store: createPgliteStore(pool) }
    },
  },
]

/**
 * Awaits a promise expected to reject with a `ReferralError`.
 *
 * @param promise - The call.
 * @returns The error.
 */
const rejection = async (promise: Promise<unknown>): Promise<ReferralError> => {
  try {
    await promise
  } catch (error) {
    if (error instanceof ReferralError) return error
    throw error
  }
  throw new Error('expected a ReferralError rejection')
}

/** A code row's `uses` column as stored. */
interface UsesRow {
  uses: number | string
}

describe.each(backends)('database referral provider on $name', (backend) => {
  let pool: DatabasePool
  const referrals = createProvider()

  /**
   * Reads a code's stored use count.
   *
   * @param code - The code.
   * @returns Its `uses` column.
   */
  const usesOf = async (code: ReferralCode): Promise<number> =>
    Number((await findById<UsesRow>('referral_codes', code.id))?.uses)

  /**
   * Counts the attribution rows in the table.
   *
   * @returns The row count.
   */
  const attributionCount = async (): Promise<number> =>
    Number(
      (await query<{ n: number | string }>('SELECT COUNT(*) AS n FROM referral_attributions'))
        .rows[0]?.n,
    )

  beforeAll(async () => {
    const started = await backend.start()
    pool = started.pool
    setPool(started.pool)
    setStore(started.store)
  }, 60_000)

  afterAll(async () => {
    await pool.end()
  })

  beforeEach(async () => {
    await query('DELETE FROM referral_attributions')
    await query('DELETE FROM referral_codes')
  })

  describe('codes', () => {
    it('creates a random code and reads it back unchanged', async () => {
      const expiresAt = new Date(Date.now() + 3_600_000)
      const created = await referrals.createCode({
        userId: 'alice',
        maxUses: 25,
        expiresAt,
        metadata: { campaign: 'winter', nested: { list: [1, 'two', null] } },
      })

      expect(created.code).toMatch(/^[2-9A-HJ-NP-Z]{8}$/)
      expect(created).toMatchObject({
        userId: 'alice',
        active: true,
        maxUses: 25,
        uses: 0,
        expiresAt: expiresAt.toISOString(),
      })
      await expect(referrals.getCode(created.code)).resolves.toEqual(created)
    })

    it('stores a custom code upper case and finds it in any case', async () => {
      const created = await referrals.createCode({ userId: 'alice', code: 'alice-2026' })

      expect(created.code).toBe('ALICE-2026')
      expect(created.maxUses).toBeNull()
      expect(created.expiresAt).toBeNull()
      await expect(referrals.getCode('  Alice-2026 ')).resolves.toEqual(created)
    })

    it('refuses a custom code that is taken in any letter case', async () => {
      await referrals.createCode({ userId: 'alice', code: 'WINTER' })

      const error = await rejection(referrals.createCode({ userId: 'bob', code: 'winter' }))
      expect(error.code).toBe('code_taken')
      expect(error.statusCode).toBe(409)
    })

    it('returns null for an unknown or malformed code', async () => {
      await expect(referrals.getCode('ZZZZ-9999')).resolves.toBeNull()
      await expect(referrals.getCode("x' OR '1'='1")).resolves.toBeNull()
    })

    it('lists only the owner’s codes, newest first', async () => {
      const first = await referrals.createCode({ userId: 'alice', code: 'FIRST' })
      await updateById('referral_codes', first.id, { created_at: new Date(Date.now() - 60_000) })
      const second = await referrals.createCode({ userId: 'alice', code: 'SECOND' })
      await referrals.createCode({ userId: 'bob', code: 'BOBS' })

      const listed = await referrals.listCodes('alice')
      expect(listed.map((code) => code.code)).toEqual([second.code, first.code])
      await expect(referrals.listCodes('nobody')).resolves.toEqual([])
    })
  })

  describe('attributeSignup', () => {
    it('attributes the signup to the code owner and counts one use', async () => {
      const code = await referrals.createCode({ userId: 'alice', code: 'ALICE' })

      const attribution = await referrals.attributeSignup({ code: ' alice ', refereeId: 'bob' })

      expect(attribution).toMatchObject({
        codeId: code.id,
        referrerId: 'alice',
        refereeId: 'bob',
        status: 'pending',
      })
      expect(attribution.rewardAmountCents).toBeUndefined()
      expect(await usesOf(code)).toBe(1)
      await expect(referrals.getAttributionForReferee('bob')).resolves.toEqual(attribution)
      await expect(referrals.getAttributionForReferee('carol')).resolves.toBeNull()
    })

    it('blocks self-referral without using the code', async () => {
      const code = await referrals.createCode({ userId: 'alice', code: 'ALICE' })

      const error = await rejection(
        referrals.attributeSignup({ code: 'ALICE', refereeId: 'alice' }),
      )

      expect(error.code).toBe('self_referral')
      expect(await usesOf(code)).toBe(0)
      expect(await attributionCount()).toBe(0)
    })

    it('blocks a second referral of the same user, even with another referrer’s code', async () => {
      await referrals.createCode({ userId: 'alice', code: 'ALICE' })
      const bobs = await referrals.createCode({ userId: 'bob', code: 'BOBS' })
      await referrals.attributeSignup({ code: 'ALICE', refereeId: 'carol' })

      const error = await rejection(referrals.attributeSignup({ code: 'BOBS', refereeId: 'carol' }))

      expect(error.code).toBe('already_attributed')
      expect(error.statusCode).toBe(409)
      expect(await usesOf(bobs)).toBe(0)
      expect((await referrals.getAttributionForReferee('carol'))?.referrerId).toBe('alice')
    })

    it('refuses unknown, inactive and expired codes without counting a use', async () => {
      const inactive = await referrals.createCode({ userId: 'alice', code: 'OFF1' })
      await updateById('referral_codes', inactive.id, { active: false })
      const expired = await referrals.createCode({
        userId: 'alice',
        code: 'OLD1',
        expiresAt: new Date(Date.now() + 60_000),
      })
      await updateById('referral_codes', expired.id, { expires_at: new Date(Date.now() - 1_000) })

      expect(
        (await rejection(referrals.attributeSignup({ code: 'NOPE', refereeId: 'bob' }))).code,
      ).toBe('code_not_found')
      const off = await rejection(referrals.attributeSignup({ code: 'OFF1', refereeId: 'bob' }))
      expect(off.code).toBe('code_inactive')
      expect(off.statusCode).toBe(410)
      expect(
        (await rejection(referrals.attributeSignup({ code: 'OLD1', refereeId: 'bob' }))).code,
      ).toBe('code_expired')
      expect(await usesOf(inactive)).toBe(0)
      expect(await usesOf(expired)).toBe(0)
      expect(await attributionCount()).toBe(0)
    })

    it('stops at maxUses', async () => {
      const code = await referrals.createCode({ userId: 'alice', code: 'TWICE', maxUses: 2 })
      await referrals.attributeSignup({ code: 'TWICE', refereeId: 'u1' })
      await referrals.attributeSignup({ code: 'TWICE', refereeId: 'u2' })

      const error = await rejection(referrals.attributeSignup({ code: 'TWICE', refereeId: 'u3' }))

      expect(error.code).toBe('code_exhausted')
      expect(await usesOf(code)).toBe(2)
      await expect(referrals.getAttributionForReferee('u3')).resolves.toBeNull()
    })

    it('never exceeds maxUses when signups race for the last uses', async () => {
      const code = await referrals.createCode({ userId: 'alice', code: 'RACE', maxUses: 3 })

      const results = await Promise.allSettled(
        Array.from({ length: 10 }, (_, index) =>
          referrals.attributeSignup({ code: 'RACE', refereeId: `racer-${index}` }),
        ),
      )

      const fulfilled = results.filter((result) => result.status === 'fulfilled')
      const reasons = results.flatMap((result) =>
        result.status === 'rejected' ? [(result.reason as ReferralError).code] : [],
      )
      expect(fulfilled).toHaveLength(3)
      expect(reasons).toEqual(Array.from({ length: 7 }, () => 'code_exhausted'))
      expect(await usesOf(code)).toBe(3)
      expect(await attributionCount()).toBe(3)
    })

    it('attributes a racing referee once and rolls back the losers’ uses', async () => {
      const codes = await Promise.all(
        ['R1', 'R2', 'R3', 'R4', 'R5'].map((name, index) =>
          referrals.createCode({ userId: `referrer-${index}`, code: `${name}-CODE` }),
        ),
      )

      const results = await Promise.allSettled(
        codes.map((code) => referrals.attributeSignup({ code: code.code, refereeId: 'popular' })),
      )

      expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1)
      for (const result of results) {
        if (result.status === 'rejected') {
          expect((result.reason as ReferralError).code).toBe('already_attributed')
        }
      }
      const totalUses = (await Promise.all(codes.map(usesOf))).reduce((sum, n) => sum + n, 0)
      expect(totalUses).toBe(1)
      expect(await attributionCount()).toBe(1)
    })
  })

  describe('status moves', () => {
    /**
     * Creates a fresh pending referral.
     *
     * @param refereeId - The referee.
     * @param referrerId - The referrer.
     * @returns The attribution id.
     */
    const pendingReferral = async (refereeId: string, referrerId = 'alice'): Promise<string> => {
      const code = await referrals.createCode({ userId: referrerId })
      return (await referrals.attributeSignup({ code: code.code, refereeId })).id
    }

    it('moves pending → qualified → rewarded, each exactly once', async () => {
      const id = await pendingReferral('bob')

      const qualified = await referrals.markQualified(id, { amountCents: 1500, currency: 'eur' })
      expect(qualified).toMatchObject({
        id,
        status: 'qualified',
        rewardAmountCents: 1500,
        rewardCurrency: 'EUR',
      })
      expect((await rejection(referrals.markQualified(id, { amountCents: 9_999 }))).code).toBe(
        'invalid_transition',
      )

      const rewarded = await referrals.markRewarded(id)
      expect(rewarded).toMatchObject({ status: 'rewarded', rewardAmountCents: 1500 })
      const again = await rejection(referrals.markRewarded(id))
      expect(again.code).toBe('invalid_transition')
      expect(again.statusCode).toBe(409)
      expect((await rejection(referrals.markRejected(id))).code).toBe('invalid_transition')
    })

    it('defaults the reward currency and allows qualifying without a reward', async () => {
      const withAmount = await pendingReferral('bob')
      const withoutReward = await pendingReferral('carol')

      await expect(referrals.markQualified(withAmount, { amountCents: 0 })).resolves.toMatchObject({
        rewardAmountCents: 0,
        rewardCurrency: 'USD',
      })
      const bare = await referrals.markQualified(withoutReward)
      expect(bare.status).toBe('qualified')
      expect(bare.rewardAmountCents).toBeUndefined()
      expect(bare.rewardCurrency).toBeUndefined()
    })

    it('refuses rewarding a pending referral', async () => {
      const id = await pendingReferral('bob')

      expect((await rejection(referrals.markRewarded(id))).code).toBe('invalid_transition')
    })

    it('lets exactly one of several concurrent payouts claim the reward', async () => {
      const id = await pendingReferral('bob')
      await referrals.markQualified(id, { amountCents: 1000 })

      const results = await Promise.allSettled(
        Array.from({ length: 5 }, () => referrals.markRewarded(id)),
      )

      expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1)
    })

    it('rejects pending and qualified referrals, which then cannot move', async () => {
      const pending = await pendingReferral('bob')
      const qualified = await pendingReferral('carol')
      await referrals.markQualified(qualified, { amountCents: 500 })

      await expect(referrals.markRejected(pending)).resolves.toMatchObject({ status: 'rejected' })
      await expect(referrals.markRejected(qualified)).resolves.toMatchObject({ status: 'rejected' })
      expect((await rejection(referrals.markQualified(pending))).code).toBe('invalid_transition')
      expect((await rejection(referrals.markRewarded(qualified))).code).toBe('invalid_transition')
    })

    it('answers attribution_not_found for an unknown or malformed id', async () => {
      for (const id of [randomUUID(), 'not-a-uuid', "1' OR '1'='1"]) {
        expect((await rejection(referrals.markQualified(id))).code).toBe('attribution_not_found')
        expect((await rejection(referrals.markRewarded(id))).code).toBe('attribution_not_found')
        expect((await rejection(referrals.markRejected(id))).code).toBe('attribution_not_found')
      }
    })
  })

  describe('getStats', () => {
    it('counts a referrer’s referrals by status and sums rewarded amounts', async () => {
      const code = await referrals.createCode({ userId: 'alice', code: 'STATS' })
      const ids: Record<string, string> = {}
      for (const referee of ['p', 'q', 'r', 'x']) {
        ids[referee] = (await referrals.attributeSignup({ code: code.code, refereeId: referee })).id
      }
      await referrals.markQualified(ids.q, { amountCents: 500 })
      await referrals.markQualified(ids.r, { amountCents: 1000 })
      await referrals.markRewarded(ids.r)
      await referrals.markRejected(ids.x)
      // Another referrer's rewarded referral never counts for alice.
      const other = await referrals.createCode({ userId: 'bob', code: 'OTHER' })
      const foreign = await referrals.attributeSignup({ code: other.code, refereeId: 'y' })
      await referrals.markQualified(foreign.id, { amountCents: 7000 })
      await referrals.markRewarded(foreign.id)

      await expect(referrals.getStats('alice')).resolves.toEqual({
        totalReferrals: 3,
        qualifiedReferrals: 2,
        rewardedReferrals: 1,
        totalRewardCents: 1000,
      })
      await expect(referrals.getStats('nobody')).resolves.toEqual({
        totalReferrals: 0,
        qualifiedReferrals: 0,
        rewardedReferrals: 0,
        totalRewardCents: 0,
      })
    })
  })

  describe('schema guards', () => {
    it('refuses a self-referral row and a second row for one referee at the database', async () => {
      const code = await referrals.createCode({ userId: 'alice', code: 'GUARD' })
      const row = (refereeId: string, referrerId: string): Record<string, unknown> => ({
        id: randomUUID(),
        code_id: code.id,
        referrer_id: referrerId,
        referee_id: refereeId,
        status: 'pending',
        created_at: new Date(),
        updated_at: new Date(),
      })

      await expect(insertRow('referral_attributions', row('alice', 'alice'))).rejects.toThrow()
      await insertRow('referral_attributions', row('bob', 'alice'))
      await expect(insertRow('referral_attributions', row('bob', 'carol'))).rejects.toThrow()
      expect(await attributionCount()).toBe(1)
    })

    it('refuses an unknown status at the database', async () => {
      const code = await referrals.createCode({ userId: 'alice', code: 'STATUS' })

      await expect(
        insertRow('referral_attributions', {
          id: randomUUID(),
          code_id: code.id,
          referrer_id: 'alice',
          referee_id: 'bob',
          status: 'paid',
          created_at: new Date(),
          updated_at: new Date(),
        }),
      ).rejects.toThrow()
    })
  })
})
