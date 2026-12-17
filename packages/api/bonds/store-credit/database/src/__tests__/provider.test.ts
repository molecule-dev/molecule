/**
 * Unit tests for the database gift-cards provider, with `@molecule/api-database` mocked:
 * validation before any database call, the exact parameterized SQL, refusal mapping,
 * row mapping and configuration checks.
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
import { GiftCardError } from '@molecule/api-store-credit'

import { hashGiftCardCode } from '../codes.js'
import { createProvider, provider } from '../provider.js'

const mockCreate = vi.mocked(db.create)
const mockFindById = vi.mocked(db.findById)
const mockFindMany = vi.mocked(db.findMany)
const mockFindOne = vi.mocked(db.findOne)
const mockQuery = vi.mocked(db.query)
const mockWithTransaction = vi.mocked(db.withTransaction)

const CARD_ID = '0f8fad5b-d9cb-469f-a165-70867728950e'
const CODE = '7KQM-3XWD-9TPA-HC4N-B2RF'
const CODE_HASH = hashGiftCardCode('7KQM3XWD9TPAHC4NB2RF')

/**
 * Builds a stored cards-table row.
 *
 * @param overrides - Columns to replace.
 * @returns The row.
 */
const makeCardRow = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: CARD_ID,
  code_hash: CODE_HASH,
  code_last4: 'B2RF',
  initial_balance_cents: '2500',
  balance_cents: '1500',
  currency: 'USD',
  status: 'active',
  recipient_email: null,
  expires_at: null,
  metadata: null,
  transaction_count: '2',
  created_at: '2026-12-01T00:00:00.000Z',
  updated_at: '2026-12-02T00:00:00.000Z',
  ...overrides,
})

/**
 * Awaits a promise expected to reject with a `GiftCardError`.
 *
 * @param promise - The call.
 * @returns The error.
 */
const rejection = async (promise: Promise<unknown>): Promise<GiftCardError> => {
  try {
    await promise
  } catch (error) {
    if (error instanceof GiftCardError) return error
    throw error
  }
  throw new Error('expected a GiftCardError rejection')
}

/** The write methods as untyped JS callers reach them (straight from `req.body`). */
interface UntypedCalls {
  issue(params: unknown): Promise<unknown>
  redeem(params: unknown): Promise<unknown>
  refund(params: unknown): Promise<unknown>
}

/**
 * Views a provider through its untyped call signatures, to test runtime validation.
 *
 * @param giftCards - The provider.
 * @returns The same provider.
 */
const untyped = (giftCards: UntypedCalls): UntypedCalls => giftCards

/** Every mocked database function, for "nothing touched the database" checks. */
const databaseCalls = (): number =>
  [mockCreate, mockFindById, mockFindMany, mockFindOne, mockQuery, mockWithTransaction].reduce(
    (total, mock) => total + mock.mock.calls.length,
    0,
  )

describe('database gift-cards provider (unit)', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    mockCreate.mockResolvedValue({ data: null, affected: 1 })
    mockFindById.mockResolvedValue(makeCardRow())
    mockFindMany.mockResolvedValue([])
    mockFindOne.mockResolvedValue(null)
    mockQuery.mockResolvedValue({ rows: [], rowCount: 1 })
    mockWithTransaction.mockImplementation(<T>(work: () => Promise<T>) => work())
  })

  describe('redeem', () => {
    it('runs ONE atomic conditional UPDATE with the amount, id and time as parameters', async () => {
      mockFindOne.mockImplementation(async (table) =>
        table === 'gift_cards' ? makeCardRow({ balance_cents: '2500' }) : null,
      )
      mockFindById.mockResolvedValue(makeCardRow({ balance_cents: '1500', transaction_count: '2' }))

      const result = await createProvider().redeem({
        code: CODE.toLowerCase(),
        amountCents: 1000,
        referenceId: 'order-1',
        idempotencyKey: 'redeem:order-1',
      })

      expect(mockWithTransaction).toHaveBeenCalledTimes(1)
      expect(mockQuery).toHaveBeenCalledTimes(1)
      const [sql, values] = mockQuery.mock.calls[0]
      expect(sql).toBe(
        "UPDATE gift_cards SET status = CASE WHEN balance_cents = $1 THEN 'depleted' ELSE 'active' END, " +
          'balance_cents = balance_cents - $1, transaction_count = transaction_count + 1, updated_at = $3 ' +
          "WHERE id = $2 AND status = 'active' AND balance_cents >= $1 " +
          'AND (expires_at IS NULL OR expires_at > $3)',
      )
      expect(values).toEqual([1000, CARD_ID, expect.any(Date)])

      // Looked up by hash only; the plaintext code never reaches the database.
      expect(mockFindOne).toHaveBeenCalledWith('gift_cards', [
        { field: 'code_hash', operator: '=', value: CODE_HASH },
      ])
      expect(JSON.stringify(mockFindOne.mock.calls)).not.toContain('7KQM3XWD')

      expect(mockCreate).toHaveBeenCalledWith('gift_card_transactions', {
        id: expect.stringMatching(/^[0-9a-f-]{36}$/),
        card_id: CARD_ID,
        type: 'redeem',
        amount_cents: 1000,
        balance_after_cents: 1500,
        sequence_number: 2,
        reference_id: 'order-1',
        idempotency_key: 'redeem:order-1',
        created_at: values?.[2],
      })
      expect(result.card).toMatchObject({ balanceCents: 1500, initialBalanceCents: 2500 })
      expect(result.transaction).toMatchObject({ type: 'redeem', balanceAfterCents: 1500 })
    })

    it.each([
      ['a disabled card', { status: 'disabled' }, 'card_disabled'],
      ['an expired card', { expires_at: '2020-01-01T00:00:00.000Z' }, 'card_expired'],
      ['a low balance', { balance_cents: '10' }, 'insufficient_balance'],
      ['a depleted card', { status: 'depleted', balance_cents: '0' }, 'insufficient_balance'],
    ])('explains a refused update on %s as %s', async (_label, row, code) => {
      mockFindOne.mockResolvedValueOnce(makeCardRow())
      mockFindById.mockResolvedValue(makeCardRow(row))
      mockQuery.mockResolvedValue({ rows: [], rowCount: 0 })

      expect(
        (await rejection(createProvider().redeem({ code: CODE, amountCents: 100 }))).code,
      ).toBe(code)
      expect(mockCreate).not.toHaveBeenCalled()
    })

    it('answers an unknown code with not_found and no update', async () => {
      expect((await rejection(createProvider().redeem({ code: CODE, amountCents: 1 }))).code).toBe(
        'not_found',
      )
      expect(mockQuery).not.toHaveBeenCalled()
    })

    it('answers a code this bond could never have issued with not_found and no query', async () => {
      for (const code of ['ABCD', 'O'.repeat(20), "x' OR 1=1 --", 42]) {
        expect(
          (await rejection(untyped(createProvider()).redeem({ code, amountCents: 1 }))).code,
        ).toBe('not_found')
      }
      expect(databaseCalls()).toBe(0)
    })

    it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '100', null])(
      'refuses the amount %j before touching the database',
      async (amountCents) => {
        const error = await rejection(untyped(createProvider()).redeem({ code: CODE, amountCents }))
        expect(error.code).toBe('invalid_amount')
        expect(databaseCalls()).toBe(0)
      },
    )

    it.each([
      ['an empty key', { idempotencyKey: '' }],
      ['a numeric key', { idempotencyKey: 7 }],
      ['an over-long key', { idempotencyKey: 'k'.repeat(256) }],
      ['a key with a newline', { idempotencyKey: 'a\nb' }],
      ['an empty reference', { referenceId: '' }],
      ['a bad currency', { currency: 'dollars' }],
    ])('refuses %s as invalid_input before touching the database', async (_label, extra) => {
      const error = await rejection(
        untyped(createProvider()).redeem({ code: CODE, amountCents: 1, ...extra }),
      )
      expect(error.code).toBe('invalid_input')
      expect(databaseCalls()).toBe(0)
    })

    it('refuses a missing params object as invalid_input', async () => {
      for (const params of [undefined, null, 'code', []]) {
        expect((await rejection(untyped(createProvider()).redeem(params))).code).toBe(
          'invalid_input',
        )
        expect((await rejection(untyped(createProvider()).issue(params))).code).toBe(
          'invalid_input',
        )
        expect((await rejection(untyped(createProvider()).refund(params))).code).toBe(
          'invalid_input',
        )
      }
      expect(databaseCalls()).toBe(0)
    })

    it('rethrows the change error when the idempotency re-check itself fails', async () => {
      const failure = new Error('connection reset')
      mockWithTransaction.mockRejectedValueOnce(failure)
      mockFindOne.mockResolvedValueOnce(null).mockRejectedValueOnce(new Error('still down'))

      await expect(
        createProvider().redeem({ code: CODE, amountCents: 1, idempotencyKey: 'k' }),
      ).rejects.toBe(failure)
    })
  })

  describe('refund', () => {
    it('caps the balance at the issued value inside the same UPDATE', async () => {
      await createProvider().refund({ cardId: CARD_ID.toUpperCase(), amountCents: 500 })

      const [sql, values] = mockQuery.mock.calls[0]
      expect(sql).toBe(
        "UPDATE gift_cards SET status = 'active', balance_cents = balance_cents + $1, " +
          'transaction_count = transaction_count + 1, updated_at = $3 ' +
          "WHERE id = $2 AND status IN ('active', 'depleted') " +
          'AND balance_cents + $1 <= initial_balance_cents ' +
          'AND (expires_at IS NULL OR expires_at > $3)',
      )
      expect(values).toEqual([500, CARD_ID, expect.any(Date)])
    })

    it('explains a refused refund on an active card as refund_exceeds_redeemed', async () => {
      mockQuery.mockResolvedValue({ rows: [], rowCount: 0 })
      expect(
        (await rejection(createProvider().refund({ cardId: CARD_ID, amountCents: 5000 }))).code,
      ).toBe('refund_exceeds_redeemed')
    })

    it('needs a string card id; any other string is an unknown card', async () => {
      expect(
        (await rejection(untyped(createProvider()).refund({ cardId: 42, amountCents: 1 }))).code,
      ).toBe('invalid_input')
      expect(
        (await rejection(createProvider().refund({ cardId: 'card-1', amountCents: 1 }))).code,
      ).toBe('not_found')
      expect(databaseCalls()).toBe(0)
    })
  })

  describe('issue', () => {
    it('inserts the hash and last 4 of the code, never the code itself, with its issue entry', async () => {
      const issued = await createProvider({ defaultCurrency: 'gbp' }).issue({ amountCents: 2500 })

      expect(mockWithTransaction).toHaveBeenCalledTimes(1)
      expect(mockCreate).toHaveBeenCalledTimes(2)
      const [cardTable, cardRow] = mockCreate.mock.calls[0]
      const [ledgerTable, entryRow] = mockCreate.mock.calls[1]
      const normalized = issued.code.replaceAll('-', '')

      expect(cardTable).toBe('gift_cards')
      expect(cardRow).toMatchObject({
        id: issued.id,
        code_hash: hashGiftCardCode(normalized),
        code_last4: normalized.slice(-4),
        initial_balance_cents: 2500,
        balance_cents: 2500,
        currency: 'GBP',
        status: 'active',
        transaction_count: 1,
      })
      expect(cardRow).not.toHaveProperty('code')
      expect(JSON.stringify(mockCreate.mock.calls)).not.toContain(normalized)
      expect(ledgerTable).toBe('gift_card_transactions')
      expect(entryRow).toMatchObject({
        card_id: issued.id,
        type: 'issue',
        amount_cents: 2500,
        balance_after_cents: 2500,
        sequence_number: 1,
      })
    })

    it.each([
      ['a past expiry', { expiresAt: new Date(Date.now() - 1000) }],
      ['an unparseable expiry', { expiresAt: 'soon' }],
      ['an expiry of the wrong type', { expiresAt: 1234 }],
      ['a bad email', { recipientEmail: 'not an email' }],
      ['an email with a newline', { recipientEmail: 'a@example.com\nBcc: b@example.com' }],
      ['an over-long email', { recipientEmail: `${'a'.repeat(250)}@example.com` }],
      ['array metadata', { metadata: ['x'] }],
      ['class-instance metadata', { metadata: new Date() }],
      ['over-large metadata', { metadata: { blob: 'x'.repeat(20_000) } }],
      ['a bad currency', { currency: 'US' }],
    ])('refuses %s as invalid_input before touching the database', async (_label, extra) => {
      const error = await rejection(untyped(createProvider()).issue({ amountCents: 100, ...extra }))
      expect(error.code).toBe('invalid_input')
      expect(databaseCalls()).toBe(0)
    })

    it('refuses circular metadata as invalid_input, keeping the JSON error as the cause', async () => {
      const metadata: Record<string, unknown> = {}
      metadata.self = metadata
      const error = await rejection(createProvider().issue({ amountCents: 100, metadata }))
      expect(error.code).toBe('invalid_input')
      expect(error.cause).toBeInstanceOf(TypeError)
    })

    it('gives up after 3 colliding codes', async () => {
      mockWithTransaction.mockRejectedValue(
        Object.assign(new Error('duplicate key value'), { code: '23505' }),
      )
      await expect(createProvider().issue({ amountCents: 100 })).rejects.toThrow(
        /unused code in 3 attempts/,
      )
      expect(mockWithTransaction).toHaveBeenCalledTimes(3)
    })

    it('rethrows a failure that is not a code collision', async () => {
      const failure = new Error('disk full')
      mockWithTransaction.mockRejectedValue(failure)
      await expect(createProvider().issue({ amountCents: 100 })).rejects.toBe(failure)
      expect(mockWithTransaction).toHaveBeenCalledTimes(1)
    })
  })

  describe('reads', () => {
    it('reports a status value it never writes as disabled (fail closed)', async () => {
      mockFindOne.mockResolvedValue(makeCardRow({ status: 'pending' }))
      expect((await createProvider().getByCode(CODE))?.status).toBe('disabled')
    })

    it('refuses to report a corrupt balance as a number', async () => {
      mockFindOne.mockResolvedValue(makeCardRow({ balance_cents: 'abc' }))
      await expect(createProvider().getByCode(CODE)).rejects.toThrow(
        /corrupt: balance_cents holds abc/,
      )
    })

    it('reads BIGINT columns returned as strings or bigints exactly', async () => {
      mockFindOne.mockResolvedValue(
        makeCardRow({ initial_balance_cents: 9_007_199_254_740_991n, balance_cents: '42' }),
      )
      expect(await createProvider().getByCode(CODE)).toMatchObject({
        initialBalanceCents: Number.MAX_SAFE_INTEGER,
        balanceCents: 42,
      })
    })

    it('lists the ledger by sequence number', async () => {
      await createProvider().getTransactions(CARD_ID)
      expect(mockFindMany).toHaveBeenCalledWith('gift_card_transactions', {
        where: [{ field: 'card_id', operator: '=', value: CARD_ID }],
        orderBy: [{ field: 'sequence_number', direction: 'asc' }],
      })
    })

    it('disables with a conditional UPDATE that leaves an already-disabled card untouched', async () => {
      mockFindById.mockResolvedValue(makeCardRow({ status: 'disabled' }))
      await expect(createProvider().disable(CARD_ID)).resolves.toMatchObject({
        status: 'disabled',
      })
      expect(mockQuery).toHaveBeenCalledWith(
        "UPDATE gift_cards SET status = 'disabled', updated_at = $2 WHERE id = $1 AND status <> 'disabled'",
        [CARD_ID, expect.any(Date)],
      )
    })
  })

  describe('configuration', () => {
    it('writes custom table names into the SQL', async () => {
      await createProvider({
        tableName: 'shop_cards',
        transactionsTableName: 'shop_card_ledger',
      }).refund({ cardId: CARD_ID, amountCents: 1 })
      expect(mockQuery.mock.calls[0][0]).toMatch(/^UPDATE shop_cards SET /)
      expect(mockCreate.mock.calls[0][0]).toBe('shop_card_ledger')
    })

    it.each([
      [{ tableName: 'cards; DROP TABLE users' }, TypeError],
      [{ transactionsTableName: '1ledger' }, TypeError],
      [{ tableName: 'same', transactionsTableName: 'SAME' }, TypeError],
      [{ defaultCurrency: 'euro' }, TypeError],
    ])('refuses the configuration %j', (config, type) => {
      expect(() => createProvider(config)).toThrow(type)
    })

    it('the default provider is a lazily-created database provider', () => {
      expect(provider.name).toBe('database')
      expect(typeof provider.redeem).toBe('function')
    })
  })
})
