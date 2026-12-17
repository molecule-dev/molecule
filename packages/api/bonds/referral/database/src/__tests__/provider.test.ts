/**
 * Unit tests for the database referral provider, with `@molecule/api-database`
 * mocked: validation before any query, the exact parameterized SQL, the fraud
 * checks' order, error mapping and row mapping.
 *
 * @module
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@molecule/api-database', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  create: vi.fn(),
  findById: vi.fn(),
  findMany: vi.fn(),
  findOne: vi.fn(),
  query: vi.fn(),
  withTransaction: vi.fn(),
}))

import * as db from '@molecule/api-database'
import { isReferralError, ReferralError } from '@molecule/api-referral'

import { createProvider, MAX_LISTED_CODES, provider } from '../provider.js'

const mockCreate = vi.mocked(db.create)
const mockFindById = vi.mocked(db.findById)
const mockFindMany = vi.mocked(db.findMany)
const mockFindOne = vi.mocked(db.findOne)
const mockQuery = vi.mocked(db.query)
const mockWithTransaction = vi.mocked(db.withTransaction)

const CODE_ID = '6f1c1f6e-1d2b-4c35-9d55-0a4f4b8c2e11'
const ATTRIBUTION_ID = '0f8fad5b-d9cb-469f-a165-70867728950e'

/**
 * Builds a stored codes-table row.
 *
 * @param overrides - Columns to replace.
 * @returns The row.
 */
const makeCodeRow = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: CODE_ID,
  user_id: 'alice',
  code: 'ALICE-2026',
  active: true,
  max_uses: null,
  uses: 0,
  expires_at: null,
  metadata: null,
  created_at: '2026-12-01T00:00:00.000Z',
  ...overrides,
})

/**
 * Builds a stored attributions-table row.
 *
 * @param overrides - Columns to replace.
 * @returns The row.
 */
const makeAttributionRow = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: ATTRIBUTION_ID,
  code_id: CODE_ID,
  referrer_id: 'alice',
  referee_id: 'bob',
  status: 'pending',
  reward_amount_cents: null,
  reward_currency: null,
  created_at: '2026-12-02T00:00:00.000Z',
  updated_at: '2026-12-02T00:00:00.000Z',
  ...overrides,
})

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

/**
 * The data object passed to the Nth `create()` call.
 *
 * @param call - Zero-based call index.
 * @returns The inserted row.
 */
const insertedRow = (call = 0): Record<string, unknown> =>
  mockCreate.mock.calls[call]?.[1] as Record<string, unknown>

/**
 * Builds a unique-violation error like the Postgres driver's.
 *
 * @returns The error.
 */
const uniqueViolation = (): Error => Object.assign(new Error('insert failed'), { code: '23505' })

/** A `query()` result that changed `rowCount` rows. */
const changed = (rowCount: number): Awaited<ReturnType<typeof db.query>> => ({ rows: [], rowCount })

describe('database referral provider (unit)', () => {
  const referrals = createProvider()

  beforeEach(() => {
    vi.resetAllMocks()
    mockWithTransaction.mockImplementation(async (fn) => fn())
    mockCreate.mockResolvedValue({ data: null, affected: 1 })
    mockFindOne.mockResolvedValue(null)
    mockFindMany.mockResolvedValue([])
    mockFindById.mockResolvedValue(null)
  })

  describe('createProvider config', () => {
    it("names itself 'database'", () => {
      expect(referrals.name).toBe('database')
    })

    it('refuses table names that are not plain SQL identifiers', () => {
      expect(() => createProvider({ codesTableName: 'codes; DROP TABLE users' })).toThrow(TypeError)
      expect(() => createProvider({ attributionsTableName: 'a-b' })).toThrow(TypeError)
      expect(() => createProvider({ codesTableName: 'my_codes2' })).not.toThrow()
    })

    it('refuses out-of-range codeLength and maxAttempts', () => {
      expect(() => createProvider({ codeLength: 5 })).toThrow(RangeError)
      expect(() => createProvider({ codeLength: 33 })).toThrow(RangeError)
      expect(() => createProvider({ codeLength: 7.5 })).toThrow(RangeError)
      expect(() => createProvider({ maxAttempts: 0 })).toThrow(RangeError)
      expect(() => createProvider({ maxAttempts: 21 })).toThrow(RangeError)
    })

    it('refuses a defaultCurrency that is not 3 letters', () => {
      expect(() => createProvider({ defaultCurrency: 'US' })).toThrow(TypeError)
      expect(() => createProvider({ defaultCurrency: 'U$D' })).toThrow(TypeError)
    })

    it('writes custom table names into its SQL', async () => {
      const custom = createProvider({ attributionsTableName: 'my_referrals' })
      mockQuery.mockResolvedValueOnce({ rows: [], rowCount: 0 })

      await custom.getStats('alice')

      expect(mockQuery.mock.calls[0]?.[0]).toContain('FROM my_referrals WHERE')
    })
  })

  describe('createCode', () => {
    it('inserts a generated code with every column and returns it', async () => {
      const code = await referrals.createCode({
        userId: 'alice',
        maxUses: 10,
        expiresAt: '2999-01-01T00:00:00.000Z',
        metadata: { campaign: 'winter' },
      })

      expect(mockCreate).toHaveBeenCalledTimes(1)
      expect(mockCreate.mock.calls[0]?.[0]).toBe('referral_codes')
      expect(insertedRow()).toMatchObject({
        user_id: 'alice',
        code: code.code,
        active: true,
        max_uses: 10,
        uses: 0,
        expires_at: new Date('2999-01-01T00:00:00.000Z'),
        metadata: '{"campaign":"winter"}',
      })
      expect(code).toMatchObject({
        userId: 'alice',
        maxUses: 10,
        uses: 0,
        active: true,
        expiresAt: '2999-01-01T00:00:00.000Z',
        metadata: { campaign: 'winter' },
      })
      expect(code.code).toMatch(/^[2-9A-HJ-NP-Z]{8}$/)
      expect(code.id).toBe(insertedRow().id)
    })

    it('honours codeLength', async () => {
      const code = await createProvider({ codeLength: 12 }).createCode({ userId: 'alice' })

      expect(code.code).toHaveLength(12)
    })

    it('treats an empty custom code as "generate one"', async () => {
      const code = await referrals.createCode({ userId: 'alice', code: '' })

      expect(code.code).toHaveLength(8)
    })

    it('upper-cases a custom code', async () => {
      await expect(
        referrals.createCode({ userId: 'alice', code: ' alice-2026 ' }),
      ).resolves.toMatchObject({ code: 'ALICE-2026', maxUses: null, expiresAt: null })
      expect(insertedRow().code).toBe('ALICE-2026')
    })

    it.each([
      ['a missing params object', undefined, 'invalid_input'],
      ['a missing userId', {}, 'invalid_input'],
      ['a blank userId', { userId: '   ' }, 'invalid_input'],
      ['a non-string userId', { userId: 42 }, 'invalid_input'],
      ['an over-long userId', { userId: 'u'.repeat(256) }, 'invalid_input'],
      ['a malformed custom code', { userId: 'alice', code: 'a b' }, 'invalid_code'],
      ['a too-short custom code', { userId: 'alice', code: 'abc' }, 'invalid_code'],
      ['maxUses 0', { userId: 'alice', maxUses: 0 }, 'invalid_input'],
      ['fractional maxUses', { userId: 'alice', maxUses: 1.5 }, 'invalid_input'],
      ['string maxUses', { userId: 'alice', maxUses: '5' }, 'invalid_input'],
      ['a past expiresAt', { userId: 'alice', expiresAt: '2000-01-01T00:00:00Z' }, 'invalid_input'],
      ['an unreadable expiresAt', { userId: 'alice', expiresAt: 'soon' }, 'invalid_input'],
      ['a numeric expiresAt', { userId: 'alice', expiresAt: 1 }, 'invalid_input'],
      ['array metadata', { userId: 'alice', metadata: [1] }, 'invalid_input'],
      [
        'oversized metadata',
        { userId: 'alice', metadata: { x: 'y'.repeat(17_000) } },
        'invalid_input',
      ],
    ])('refuses %s before writing anything', async (_label, params, code) => {
      const error = await rejection(referrals.createCode(params as never))

      expect(error.code).toBe(code)
      expect(mockCreate).not.toHaveBeenCalled()
    })

    it('refuses metadata that cannot be serialized', async () => {
      const circular: Record<string, unknown> = {}
      circular.self = circular

      const error = await rejection(referrals.createCode({ userId: 'alice', metadata: circular }))

      expect(error.code).toBe('invalid_input')
      expect(error.cause).toBeInstanceOf(TypeError)
    })

    it('retries a generated code that collides, then succeeds', async () => {
      mockCreate
        .mockRejectedValueOnce(uniqueViolation())
        .mockResolvedValueOnce({ data: null, affected: 1 })

      const code = await referrals.createCode({ userId: 'alice' })

      expect(mockCreate).toHaveBeenCalledTimes(2)
      expect(code.code).toBe(insertedRow(1).code)
    })

    it('gives up after maxAttempts collisions', async () => {
      mockCreate.mockRejectedValue(uniqueViolation())

      await expect(
        createProvider({ maxAttempts: 3 }).createCode({ userId: 'alice' }),
      ).rejects.toThrow(/in 3 attempts/)
      expect(mockCreate).toHaveBeenCalledTimes(3)
    })

    it('reports a taken custom code as code_taken (409) without retrying', async () => {
      const driverError = uniqueViolation()
      mockCreate.mockRejectedValueOnce(driverError)

      const error = await rejection(referrals.createCode({ userId: 'alice', code: 'TAKEN' }))

      expect(error.code).toBe('code_taken')
      expect(error.statusCode).toBe(409)
      expect(error.cause).toBe(driverError)
      expect(mockCreate).toHaveBeenCalledTimes(1)
    })

    it.each([
      ['a MySQL errno', Object.assign(new Error('x'), { errno: 1062 })],
      ['a SQLite code', Object.assign(new Error('x'), { code: 'SQLITE_CONSTRAINT_UNIQUE' })],
      ['a driver message', new Error('UNIQUE constraint failed: referral_codes.code')],
      ['a wrapped cause', new Error('store failed', { cause: uniqueViolation() })],
    ])('recognizes a collision from %s', async (_label, driverError) => {
      mockCreate.mockRejectedValueOnce(driverError)

      expect((await rejection(referrals.createCode({ userId: 'alice', code: 'TAKEN' }))).code).toBe(
        'code_taken',
      )
    })

    it('recognizes a collision from an uncoded error when the code now exists', async () => {
      mockCreate.mockRejectedValueOnce(new Error('opaque failure'))
      mockFindOne.mockResolvedValueOnce(makeCodeRow({ code: 'TAKEN' }))

      expect((await rejection(referrals.createCode({ userId: 'alice', code: 'TAKEN' }))).code).toBe(
        'code_taken',
      )
    })

    it('rethrows an unrelated insert failure', async () => {
      const failure = new Error('connection lost')
      mockCreate.mockRejectedValueOnce(failure)
      mockFindOne.mockRejectedValueOnce(new Error('still down'))

      await expect(referrals.createCode({ userId: 'alice', code: 'FINE' })).rejects.toBe(failure)
    })
  })

  describe('getCode / listCodes', () => {
    it('looks a code up by its normalized form', async () => {
      mockFindOne.mockResolvedValueOnce(makeCodeRow())

      await expect(referrals.getCode(' alice-2026 ')).resolves.toMatchObject({ code: 'ALICE-2026' })
      expect(mockFindOne).toHaveBeenCalledWith('referral_codes', [
        { field: 'code', operator: '=', value: 'ALICE-2026' },
      ])
    })

    it('returns null for a malformed code without querying', async () => {
      await expect(referrals.getCode('%')).resolves.toBeNull()
      await expect(referrals.getCode(undefined as never)).resolves.toBeNull()
      expect(mockFindOne).not.toHaveBeenCalled()
    })

    it('ignores a row whose code differs from the one asked for', async () => {
      mockFindOne.mockResolvedValueOnce(makeCodeRow({ code: 'alice-2026' }))

      await expect(referrals.getCode('ALICE-2026')).resolves.toBeNull()
    })

    it('maps driver values: 0/1 booleans, BIGINT strings, JSON text, Dates', async () => {
      mockFindOne.mockResolvedValueOnce(
        makeCodeRow({
          active: 0,
          max_uses: '25',
          uses: 7n,
          expires_at: new Date('2027-01-01T00:00:00.000Z'),
          metadata: '{"campaign":"winter"}',
          created_at: new Date('2026-12-01T00:00:00.000Z'),
        }),
      )

      await expect(referrals.getCode('ALICE-2026')).resolves.toEqual({
        id: CODE_ID,
        userId: 'alice',
        code: 'ALICE-2026',
        active: false,
        maxUses: 25,
        uses: 7,
        expiresAt: '2027-01-01T00:00:00.000Z',
        metadata: { campaign: 'winter' },
        createdAt: '2026-12-01T00:00:00.000Z',
      })
    })

    it('drops metadata that is not a JSON object', async () => {
      mockFindOne.mockResolvedValueOnce(makeCodeRow({ metadata: '{broken' }))
      mockFindOne.mockResolvedValueOnce(makeCodeRow({ metadata: '[1,2]' }))

      for (let read = 0; read < 2; read++) {
        const code = await referrals.getCode('ALICE-2026')
        expect(code).not.toBeNull()
        expect(code).not.toHaveProperty('metadata')
      }
    })

    it('lists the owner’s codes newest first, capped, exact owner only', async () => {
      mockFindMany.mockResolvedValueOnce([
        makeCodeRow(),
        makeCodeRow({ user_id: 'ALICE', code: 'OTHER-CASE' }),
      ])

      const codes = await referrals.listCodes('alice')

      expect(codes.map((code) => code.code)).toEqual(['ALICE-2026'])
      expect(mockFindMany).toHaveBeenCalledWith('referral_codes', {
        where: [{ field: 'user_id', operator: '=', value: 'alice' }],
        orderBy: [
          { field: 'created_at', direction: 'desc' },
          { field: 'id', direction: 'desc' },
        ],
        limit: MAX_LISTED_CODES,
      })
    })

    it('refuses to list codes for a missing user id', async () => {
      expect((await rejection(referrals.listCodes(undefined as never))).code).toBe('invalid_input')
      expect((await rejection(referrals.listCodes(''))).code).toBe('invalid_input')
      expect(mockFindMany).not.toHaveBeenCalled()
    })
  })

  describe('attributeSignup', () => {
    beforeEach(() => {
      mockFindOne.mockImplementation(async (table) =>
        table === 'referral_codes' ? (makeCodeRow() as never) : null,
      )
      mockQuery.mockResolvedValue(changed(1))
    })

    it('uses the code atomically and inserts the attribution in one transaction', async () => {
      const attribution = await referrals.attributeSignup({ code: 'alice-2026', refereeId: 'bob' })

      expect(mockWithTransaction).toHaveBeenCalledTimes(1)
      const [sql, values] = mockQuery.mock.calls[0] ?? []
      expect(sql).toBe(
        'UPDATE referral_codes SET uses = uses + 1 WHERE id = $1 AND active = $2 ' +
          'AND (max_uses IS NULL OR uses < max_uses) AND (expires_at IS NULL OR expires_at > $3)',
      )
      expect(values?.[0]).toBe(CODE_ID)
      expect(values?.[1]).toBe(true)
      expect(values?.[2]).toBeInstanceOf(Date)
      expect(mockCreate.mock.calls[0]?.[0]).toBe('referral_attributions')
      expect(insertedRow()).toMatchObject({
        id: attribution.id,
        code_id: CODE_ID,
        referrer_id: 'alice',
        referee_id: 'bob',
        status: 'pending',
        reward_amount_cents: null,
        reward_currency: null,
      })
      expect(attribution).toMatchObject({
        referrerId: 'alice',
        refereeId: 'bob',
        status: 'pending',
      })
    })

    it.each([
      ['a missing params object', undefined, 'invalid_input'],
      ['a missing refereeId', { code: 'ALICE-2026' }, 'invalid_input'],
      ['a blank refereeId', { code: 'ALICE-2026', refereeId: ' ' }, 'invalid_input'],
      ['a malformed code', { code: "' OR 1=1 --", refereeId: 'bob' }, 'code_not_found'],
      ['a missing code', { refereeId: 'bob' }, 'code_not_found'],
    ])('refuses %s before using anything', async (_label, params, code) => {
      const error = await rejection(referrals.attributeSignup(params as never))

      expect(error.code).toBe(code)
      expect(mockQuery).not.toHaveBeenCalled()
      expect(mockCreate).not.toHaveBeenCalled()
    })

    it('answers code_not_found (404) for an unknown code', async () => {
      mockFindOne.mockResolvedValue(null)

      const error = await rejection(referrals.attributeSignup({ code: 'NOPE', refereeId: 'bob' }))

      expect(error.code).toBe('code_not_found')
      expect(error.statusCode).toBe(404)
    })

    it('blocks self-referral before anything else is checked', async () => {
      mockFindOne.mockImplementation(async (table) =>
        table === 'referral_codes' ? (makeCodeRow({ active: false }) as never) : null,
      )

      const error = await rejection(
        referrals.attributeSignup({ code: 'ALICE-2026', refereeId: 'alice' }),
      )

      expect(error.code).toBe('self_referral')
      expect(error.statusCode).toBe(400)
      expect(mockQuery).not.toHaveBeenCalled()
    })

    it.each([
      ['inactive', { active: false }, 'code_inactive'],
      ['expired', { expires_at: '2000-01-01T00:00:00.000Z' }, 'code_expired'],
      ['used up', { max_uses: 3, uses: 3 }, 'code_exhausted'],
    ])('refuses an %s code with 410', async (_label, overrides, code) => {
      mockFindOne.mockImplementation(async (table) =>
        table === 'referral_codes' ? (makeCodeRow(overrides) as never) : null,
      )

      const error = await rejection(
        referrals.attributeSignup({ code: 'ALICE-2026', refereeId: 'bob' }),
      )

      expect(error.code).toBe(code)
      expect(error.statusCode).toBe(410)
      expect(mockQuery).not.toHaveBeenCalled()
    })

    it('refuses a referee who was already referred, without using the code', async () => {
      mockFindOne.mockImplementation(
        async (table) =>
          (table === 'referral_codes' ? makeCodeRow() : makeAttributionRow()) as never,
      )

      const error = await rejection(
        referrals.attributeSignup({ code: 'ALICE-2026', refereeId: 'bob' }),
      )

      expect(error.code).toBe('already_attributed')
      expect(mockQuery).not.toHaveBeenCalled()
    })

    it('reports why the atomic use failed when the code changed after it was read', async () => {
      mockQuery.mockResolvedValueOnce(changed(0))
      mockFindById.mockResolvedValueOnce(makeCodeRow({ max_uses: 1, uses: 1 }))

      const error = await rejection(
        referrals.attributeSignup({ code: 'ALICE-2026', refereeId: 'bob' }),
      )

      expect(error.code).toBe('code_exhausted')
      expect(mockCreate).not.toHaveBeenCalled()
    })

    it('reports code_not_found when the code vanished after it was read', async () => {
      mockQuery.mockResolvedValueOnce(changed(0))

      expect(
        (await rejection(referrals.attributeSignup({ code: 'ALICE-2026', refereeId: 'bob' }))).code,
      ).toBe('code_not_found')
    })

    it('maps a racing duplicate referee (unique violation) to already_attributed', async () => {
      const driverError = uniqueViolation()
      mockCreate.mockRejectedValueOnce(driverError)

      const error = await rejection(
        referrals.attributeSignup({ code: 'ALICE-2026', refereeId: 'bob' }),
      )

      expect(error.code).toBe('already_attributed')
      expect(error.cause).toBe(driverError)
    })

    it('maps an uncoded failure to already_attributed when the referee now has a row', async () => {
      mockCreate.mockRejectedValueOnce(new Error('opaque'))
      let attributionLookups = 0
      mockFindOne.mockImplementation(async (table) => {
        if (table === 'referral_codes') return makeCodeRow() as never
        attributionLookups += 1
        return (attributionLookups === 1 ? null : makeAttributionRow()) as never
      })

      expect(
        (await rejection(referrals.attributeSignup({ code: 'ALICE-2026', refereeId: 'bob' }))).code,
      ).toBe('already_attributed')
    })

    it('rethrows an unrelated failure, including a database without transactions', async () => {
      const noTransactions = new Error('withTransaction(): no interactive transactions (D1)')
      mockWithTransaction.mockRejectedValueOnce(noTransactions)

      await expect(
        referrals.attributeSignup({ code: 'ALICE-2026', refereeId: 'bob' }),
      ).rejects.toBe(noTransactions)
    })
  })

  describe('status moves', () => {
    beforeEach(() => {
      mockQuery.mockResolvedValue(changed(1))
      mockFindById.mockResolvedValue(makeAttributionRow({ status: 'qualified' }))
    })

    it('qualifies only a pending referral, storing the reward', async () => {
      await referrals.markQualified(ATTRIBUTION_ID, { amountCents: 1500, currency: 'eur' })

      const [sql, values] = mockQuery.mock.calls[0] ?? []
      expect(sql).toBe(
        'UPDATE referral_attributions SET status = $2, reward_amount_cents = $3, ' +
          'reward_currency = $4, updated_at = $5 WHERE id = $1 AND status = $6',
      )
      expect(values).toEqual([
        ATTRIBUTION_ID,
        'qualified',
        1500,
        'EUR',
        expect.any(Date),
        'pending',
      ])
    })

    it('stores the default currency, or no reward at all', async () => {
      await createProvider({ defaultCurrency: 'gbp' }).markQualified(ATTRIBUTION_ID, {
        amountCents: 100,
      })
      await referrals.markQualified(ATTRIBUTION_ID)

      expect(mockQuery.mock.calls[0]?.[1]?.slice(2, 4)).toEqual([100, 'GBP'])
      expect(mockQuery.mock.calls[1]?.[1]?.slice(2, 4)).toEqual([null, null])
    })

    it.each([
      ['a negative amount', { amountCents: -1 }],
      ['a fractional amount', { amountCents: 1.5 }],
      ['an unsafe amount', { amountCents: Number.MAX_SAFE_INTEGER + 1 }],
      ['a string amount', { amountCents: '100' }],
      ['a bad currency', { amountCents: 100, currency: 'dollars' }],
      ['a non-object reward', 100],
    ])('refuses %s before querying', async (_label, reward) => {
      expect((await rejection(referrals.markQualified(ATTRIBUTION_ID, reward as never))).code).toBe(
        'invalid_input',
      )
      expect(mockQuery).not.toHaveBeenCalled()
    })

    it('rewards only a qualified referral', async () => {
      mockFindById.mockResolvedValueOnce(makeAttributionRow({ status: 'rewarded' }))

      await expect(referrals.markRewarded(ATTRIBUTION_ID)).resolves.toMatchObject({
        status: 'rewarded',
      })
      expect(mockQuery).toHaveBeenCalledWith(
        'UPDATE referral_attributions SET status = $2, updated_at = $3 WHERE id = $1 AND status = $4',
        [ATTRIBUTION_ID, 'rewarded', expect.any(Date), 'qualified'],
      )
    })

    it('rejects only a pending or qualified referral', async () => {
      await referrals.markRejected(ATTRIBUTION_ID)

      expect(mockQuery).toHaveBeenCalledWith(
        'UPDATE referral_attributions SET status = $2, updated_at = $3 WHERE id = $1 AND status IN ($4, $5)',
        [ATTRIBUTION_ID, 'rejected', expect.any(Date), 'pending', 'qualified'],
      )
    })

    it('answers invalid_transition (409) naming the current status when nothing changed', async () => {
      mockQuery.mockResolvedValueOnce(changed(0))
      mockFindById.mockResolvedValueOnce(makeAttributionRow({ status: 'rewarded' }))

      const error = await rejection(referrals.markRewarded(ATTRIBUTION_ID))

      expect(error.code).toBe('invalid_transition')
      expect(error.statusCode).toBe(409)
      expect(error.message).toBe('This referral is rewarded; it cannot be marked rewarded.')
    })

    it('answers attribution_not_found for a missing row', async () => {
      mockQuery.mockResolvedValueOnce(changed(0))
      mockFindById.mockResolvedValueOnce(null)

      expect((await rejection(referrals.markRejected(ATTRIBUTION_ID))).code).toBe(
        'attribution_not_found',
      )
    })

    it('answers attribution_not_found for a non-UUID id without querying', async () => {
      for (const id of ['42', '', "x' OR '1'='1", undefined]) {
        expect((await rejection(referrals.markRewarded(id as never))).code).toBe(
          'attribution_not_found',
        )
      }
      expect(mockQuery).not.toHaveBeenCalled()
    })

    it('maps stored reward values and reads an unknown status as rejected', async () => {
      mockFindById.mockResolvedValueOnce(
        makeAttributionRow({ status: 'paid', reward_amount_cents: '1500', reward_currency: 'EUR' }),
      )

      await expect(referrals.markRejected(ATTRIBUTION_ID)).resolves.toMatchObject({
        status: 'rejected',
        rewardAmountCents: 1500,
        rewardCurrency: 'EUR',
      })
    })
  })

  describe('getAttributionForReferee', () => {
    it('reads the referee’s attribution by exact id', async () => {
      mockFindOne.mockResolvedValueOnce(makeAttributionRow())
      mockFindOne.mockResolvedValueOnce(makeAttributionRow({ referee_id: 'BOB' }))

      await expect(referrals.getAttributionForReferee('bob')).resolves.toMatchObject({
        id: ATTRIBUTION_ID,
        refereeId: 'bob',
      })
      await expect(referrals.getAttributionForReferee('bob')).resolves.toBeNull()
      expect(mockFindOne).toHaveBeenCalledWith('referral_attributions', [
        { field: 'referee_id', operator: '=', value: 'bob' },
      ])
    })

    it('refuses a missing referee id', async () => {
      expect((await rejection(referrals.getAttributionForReferee(null as never))).code).toBe(
        'invalid_input',
      )
    })
  })

  describe('getStats', () => {
    it('runs one parameterized aggregate scoped to the referrer', async () => {
      mockQuery.mockResolvedValueOnce({
        rows: [{ total: '4', qualified: 2n, rewarded: 1, reward_cents: '1500' }],
        rowCount: 1,
      })

      await expect(referrals.getStats('alice')).resolves.toEqual({
        totalReferrals: 4,
        qualifiedReferrals: 2,
        rewardedReferrals: 1,
        totalRewardCents: 1500,
      })
      const [sql, values] = mockQuery.mock.calls[0] ?? []
      expect(sql).toContain('FROM referral_attributions WHERE referrer_id = $1 AND status <> $4')
      expect(values).toEqual(['alice', 'qualified', 'rewarded', 'rejected'])
    })

    it('reads NULL sums (no rows) as zero', async () => {
      mockQuery.mockResolvedValueOnce({
        rows: [{ total: 0, qualified: null, rewarded: null, reward_cents: null }],
        rowCount: 1,
      })

      await expect(referrals.getStats('alice')).resolves.toEqual({
        totalReferrals: 0,
        qualifiedReferrals: 0,
        rewardedReferrals: 0,
        totalRewardCents: 0,
      })
    })

    it('refuses a missing user id before querying', async () => {
      expect((await rejection(referrals.getStats(undefined as never))).code).toBe('invalid_input')
      expect(mockQuery).not.toHaveBeenCalled()
    })
  })

  it('every refusal is a tagged ReferralError', async () => {
    const error = await rejection(referrals.getStats(''))

    expect(isReferralError(error, 'invalid_input')).toBe(true)
    expect(error.errorKey).toBe('referral.error.invalid_input')
  })

  it('the default provider is created lazily and delegates', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [], rowCount: 0 })

    expect(provider.name).toBe('database')
    await expect(provider.getStats('alice')).resolves.toMatchObject({ totalReferrals: 0 })
  })
})
