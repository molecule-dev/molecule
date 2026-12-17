/**
 * Integration tests: the shipped `__setup__/gift-cards.sql` and every provider
 * method against real databases — SQLite (`@molecule/api-database-sqlite`) and
 * Postgres (`@molecule/api-database-pglite`) — through `@molecule/api-database`.
 *
 * @module
 */

import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  create as insertRow,
  type DatabasePool,
  type DataStore,
  findById,
  query,
  setPool,
  setStore,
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
import { GiftCardError, type IssuedGiftCard } from '@molecule/api-store-credit'

import { GIFT_CARD_CODE_ALPHABET } from '../codes.js'
import { createProvider } from '../provider.js'

vi.mock('node:crypto', async (importOriginal) => {
  const actual = await importOriginal<{ randomBytes: typeof randomBytes }>()
  return { ...actual, randomBytes: vi.fn(actual.randomBytes) }
})

const SETUP_DIR = fileURLToPath(new URL('../__setup__', import.meta.url))

/** A formatted issued code: five hyphen-separated groups of 4 alphabet symbols. */
const FORMATTED_CODE = /^[2-9A-HJ-NP-Z]{4}(?:-[2-9A-HJ-NP-Z]{4}){4}$/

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
      await createSqliteMigrator(SETUP_DIR, { namespace: 'gift-cards' })()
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

/**
 * Removes the hyphens from a formatted code.
 *
 * @param code - The formatted code.
 * @returns The normalized code.
 */
const normalize = (code: string): string => code.replaceAll('-', '')

/**
 * Serializes rows for a "does any stored value contain …" check (BIGINT may come back as a bigint).
 *
 * @param rows - The rows.
 * @returns Their JSON text.
 */
const dump = (rows: unknown[]): string =>
  JSON.stringify(rows, (_key, value: unknown) =>
    typeof value === 'bigint' ? value.toString() : value,
  )

describe.each(backends)('database gift-cards provider on $name', (backend) => {
  let pool: DatabasePool
  const giftCards = createProvider()

  /**
   * Issues a USD card.
   *
   * @param amountCents - The starting balance.
   * @returns The issued card.
   */
  const issue = (amountCents: number): Promise<IssuedGiftCard> => giftCards.issue({ amountCents })

  /**
   * Reads a card's balance.
   *
   * @param card - The card.
   * @returns Its balance in cents.
   */
  const balanceOf = async (card: { id: string }): Promise<number> => {
    const ledger = await giftCards.getTransactions(card.id)
    return ledger[ledger.length - 1].balanceAfterCents
  }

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
    await query('DELETE FROM gift_card_transactions')
    await query('DELETE FROM gift_cards')
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('issues a card: returns the code once and stores only its SHA-256 and last 4', async () => {
    const expiresAt = new Date(Date.now() + 86_400_000)
    const issued = await giftCards.issue({
      amountCents: 5000,
      currency: 'eur',
      recipientEmail: 'ana@example.com',
      expiresAt,
      metadata: { orderId: 'order-1', nested: { list: [1, 'two', null] } },
    })

    expect(issued.code).toMatch(FORMATTED_CODE)
    const normalized = normalize(issued.code)
    expect(issued).toMatchObject({
      codeLast4: normalized.slice(-4),
      initialBalanceCents: 5000,
      balanceCents: 5000,
      currency: 'EUR',
      status: 'active',
      recipientEmail: 'ana@example.com',
      expiresAt: expiresAt.toISOString(),
      metadata: { orderId: 'order-1', nested: { list: [1, 'two', null] } },
    })

    const row = await findById<{ code_hash: string; code_last4: string }>('gift_cards', issued.id)
    expect(row?.code_hash).toBe(createHash('sha256').update(normalized).digest('hex'))
    expect(row?.code_last4).toBe(normalized.slice(-4))
    const stored = dump([
      ...(await query('SELECT * FROM gift_cards')).rows,
      ...(await query('SELECT * FROM gift_card_transactions')).rows,
    ])
    expect(stored).not.toContain(normalized)
    expect(stored).not.toContain(issued.code)
    expect(stored).not.toContain(normalized.slice(0, 8))

    const { code: _code, ...card } = issued
    await expect(giftCards.getByCode(issued.code)).resolves.toEqual(card)
    expect(await giftCards.getTransactions(issued.id)).toEqual([
      expect.objectContaining({
        cardId: issued.id,
        type: 'issue',
        amountCents: 5000,
        balanceAfterCents: 5000,
      }),
    ])
  })

  it('issues in the default currency with no optional fields', async () => {
    const issued = await issue(2500)
    expect(issued).toMatchObject({ currency: 'USD', expiresAt: null, status: 'active' })
    expect(issued).not.toHaveProperty('recipientEmail')
    expect(issued).not.toHaveProperty('metadata')
  })

  it('finds a code in any case, with spaces or hyphens; anything else is null', async () => {
    const issued = await issue(1000)
    const normalized = normalize(issued.code)
    for (const variant of [
      normalized,
      normalized.toLowerCase(),
      ` ${issued.code.toLowerCase().replaceAll('-', ' ')} `,
    ]) {
      expect((await giftCards.getByCode(variant))?.id).toBe(issued.id)
    }

    const otherSymbol = GIFT_CARD_CODE_ALPHABET.split('').find((s) => s !== normalized[0]) ?? '2'
    const row = await findById<{ code_hash: string }>('gift_cards', issued.id)
    for (const miss of [
      otherSymbol + normalized.slice(1),
      normalized.slice(0, 16),
      row?.code_hash ?? 'hash',
      "x' OR '1'='1",
      'nope',
      '',
    ]) {
      await expect(giftCards.getByCode(miss)).resolves.toBeNull()
    }
  })

  it('a leaked row cannot be spent: neither the hash nor the last 4 work as a code', async () => {
    const issued = await issue(1000)
    const row = await findById<{ code_hash: string; code_last4: string }>('gift_cards', issued.id)
    for (const code of [row?.code_hash ?? '', row?.code_last4 ?? '']) {
      expect((await rejection(giftCards.redeem({ code, amountCents: 1 }))).code).toBe('not_found')
    }
    expect(await balanceOf(issued)).toBe(1000)
  })

  it('redeems down to zero, marks the card depleted, then refuses with insufficient_balance', async () => {
    const issued = await issue(2500)
    const first = await giftCards.redeem({
      code: issued.code,
      amountCents: 1000,
      referenceId: 'order-1',
    })
    expect(first.card).toMatchObject({ id: issued.id, balanceCents: 1500, status: 'active' })
    expect(first.transaction).toMatchObject({
      cardId: issued.id,
      type: 'redeem',
      amountCents: 1000,
      balanceAfterCents: 1500,
      referenceId: 'order-1',
    })
    expect(first.transaction).not.toHaveProperty('idempotencyKey')

    const second = await giftCards.redeem({ code: issued.code, amountCents: 1500 })
    expect(second.card).toMatchObject({ balanceCents: 0, status: 'depleted' })

    const error = await rejection(giftCards.redeem({ code: issued.code, amountCents: 1 }))
    expect(error.code).toBe('insufficient_balance')
    expect(error.statusCode).toBe(409)
    expect(
      (await giftCards.getTransactions(issued.id)).map((entry) => [
        entry.type,
        entry.amountCents,
        entry.balanceAfterCents,
      ]),
    ).toEqual([
      ['issue', 2500, 2500],
      ['redeem', 1000, 1500],
      ['redeem', 1500, 0],
    ])
  })

  it('refuses an amount above the balance and writes nothing', async () => {
    const issued = await issue(1000)
    const error = await rejection(giftCards.redeem({ code: issued.code, amountCents: 1001 }))
    expect(error.code).toBe('insufficient_balance')
    expect(await giftCards.getByCode(issued.code)).toMatchObject({
      balanceCents: 1000,
      status: 'active',
    })
    expect(await giftCards.getTransactions(issued.id)).toHaveLength(1)
  })

  it('concurrent redemptions never spend more than the balance', async () => {
    const issued = await issue(1000)
    const results = await Promise.allSettled(
      Array.from({ length: 10 }, (_, index) =>
        giftCards.redeem({ code: issued.code, amountCents: 300, referenceId: `order-${index}` }),
      ),
    )

    const won = results.filter((result) => result.status === 'fulfilled')
    const lost = results.filter((result) => result.status === 'rejected')
    expect(won).toHaveLength(3)
    expect(
      lost.every(
        (result) =>
          result.reason instanceof GiftCardError && result.reason.code === 'insufficient_balance',
      ),
    ).toBe(true)
    const ledger = await giftCards.getTransactions(issued.id)
    expect(ledger.map((entry) => entry.balanceAfterCents)).toEqual([1000, 700, 400, 100])
    expect((await giftCards.getByCode(issued.code))?.balanceCents).toBe(100)
  })

  it('concurrent full-balance redemptions: exactly one wins', async () => {
    const issued = await issue(500)
    const results = await Promise.allSettled(
      Array.from({ length: 8 }, () => giftCards.redeem({ code: issued.code, amountCents: 500 })),
    )
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1)
    expect(await giftCards.getByCode(issued.code)).toMatchObject({
      balanceCents: 0,
      status: 'depleted',
    })
    expect(await giftCards.getTransactions(issued.id)).toHaveLength(2)
  })

  it('a retried redeem with the same idempotency key replays the first result and charges once', async () => {
    const issued = await issue(2500)
    const request = {
      code: issued.code,
      amountCents: 1000,
      referenceId: 'order-1',
      idempotencyKey: 'redeem:order-1',
    }
    const first = await giftCards.redeem(request)
    expect(first.transaction.idempotencyKey).toBe('redeem:order-1')
    const retry = await giftCards.redeem({ ...request, code: issued.code.toLowerCase() })

    expect(retry.transaction).toEqual(first.transaction)
    expect(retry.card.balanceCents).toBe(1500)
    expect(await giftCards.getTransactions(issued.id)).toHaveLength(2)
  })

  it('concurrent twins with one key charge once and all get the same entry', async () => {
    const issued = await issue(2500)
    const results = await Promise.all(
      Array.from({ length: 6 }, () =>
        giftCards.redeem({ code: issued.code, amountCents: 1000, idempotencyKey: 'twin-key' }),
      ),
    )
    expect(new Set(results.map((result) => result.transaction.id)).size).toBe(1)
    expect(await balanceOf(issued)).toBe(1500)
    expect(await giftCards.getTransactions(issued.id)).toHaveLength(2)
  })

  it('twins that spend the whole balance all succeed with the one entry, never insufficient_balance', async () => {
    const issued = await issue(1000)
    const results = await Promise.all(
      Array.from({ length: 4 }, () =>
        giftCards.redeem({ code: issued.code, amountCents: 1000, idempotencyKey: 'all-of-it' }),
      ),
    )
    expect(new Set(results.map((result) => result.transaction.id)).size).toBe(1)
    expect(results.every((result) => result.card.status === 'depleted')).toBe(true)

    // A later retry, after the card is empty, still gets the original success.
    const retry = await giftCards.redeem({
      code: issued.code,
      amountCents: 1000,
      idempotencyKey: 'all-of-it',
    })
    expect(retry.transaction.id).toBe(results[0].transaction.id)
    expect(await giftCards.getTransactions(issued.id)).toHaveLength(2)
  })

  it('the same key for a different request is idempotency_conflict and moves no money', async () => {
    const usd = await issue(2500)
    const other = await issue(2500)
    await giftCards.redeem({
      code: usd.code,
      amountCents: 1000,
      referenceId: 'order-1',
      idempotencyKey: 'k1',
    })

    const original = {
      code: usd.code,
      amountCents: 1000,
      referenceId: 'order-1',
      idempotencyKey: 'k1',
    }
    for (const reuse of [
      () => giftCards.redeem({ ...original, amountCents: 999 }),
      () => giftCards.redeem({ ...original, code: other.code }),
      () => giftCards.redeem({ ...original, referenceId: 'order-9' }),
      () => giftCards.redeem({ ...original, referenceId: undefined }),
      () => giftCards.redeem({ ...original, currency: 'EUR' }),
      () => giftCards.refund({ ...original, cardId: usd.id }),
    ]) {
      const error = await rejection(reuse())
      expect(error.code).toBe('idempotency_conflict')
      expect(error.statusCode).toBe(409)
    }
    expect(await balanceOf(usd)).toBe(1500)
    expect(await balanceOf(other)).toBe(2500)
    expect(await giftCards.getTransactions(usd.id)).toHaveLength(2)
    expect(await giftCards.getTransactions(other.id)).toHaveLength(1)
  })

  it('the database itself refuses a second ledger row with a used idempotency key', async () => {
    const issued = await issue(2500)
    const { transaction } = await giftCards.redeem({
      code: issued.code,
      amountCents: 100,
      idempotencyKey: 'only-once',
    })
    await expect(
      insertRow('gift_card_transactions', {
        id: randomUUID(),
        card_id: issued.id,
        type: 'redeem',
        amount_cents: 100,
        balance_after_cents: 2300,
        sequence_number: 99,
        reference_id: null,
        idempotency_key: transaction.idempotencyKey,
        created_at: new Date(),
      }),
    ).rejects.toThrow()
  })

  it('refunds put value back, re-activate a depleted card, and never exceed what was spent', async () => {
    const issued = await issue(2000)
    expect((await rejection(giftCards.refund({ cardId: issued.id, amountCents: 1 }))).code).toBe(
      'refund_exceeds_redeemed',
    )

    await giftCards.redeem({ code: issued.code, amountCents: 2000 })
    const partial = await giftCards.refund({
      cardId: issued.id,
      amountCents: 500,
      referenceId: 'refund-1',
    })
    expect(partial.card).toMatchObject({ balanceCents: 500, status: 'active' })
    expect(partial.transaction).toMatchObject({
      type: 'refund',
      amountCents: 500,
      balanceAfterCents: 500,
      referenceId: 'refund-1',
    })

    await giftCards.refund({ cardId: issued.id, amountCents: 1500 })
    const error = await rejection(giftCards.refund({ cardId: issued.id, amountCents: 1 }))
    expect(error.code).toBe('refund_exceeds_redeemed')
    expect((await giftCards.getByCode(issued.code))?.balanceCents).toBe(2000)
  })

  it('a retried refund with the same key credits once, sequentially and concurrently', async () => {
    const issued = await issue(2000)
    await giftCards.redeem({ code: issued.code, amountCents: 1500 })
    const request = { cardId: issued.id, amountCents: 1500, idempotencyKey: 'refund:order-1' }

    const results = await Promise.all([
      giftCards.refund(request),
      giftCards.refund(request),
      giftCards.refund(request),
    ])
    const retry = await giftCards.refund({ ...request, cardId: issued.id.toUpperCase() })
    expect(new Set([...results, retry].map((result) => result.transaction.id)).size).toBe(1)
    expect(await balanceOf(issued)).toBe(2000)
    expect(await giftCards.getTransactions(issued.id)).toHaveLength(3)
  })

  it('disable: keeps the balance, refuses redeems and refunds, and is idempotent', async () => {
    const issued = await issue(2000)
    await giftCards.redeem({ code: issued.code, amountCents: 500 })

    const disabled = await giftCards.disable(issued.id)
    expect(disabled).toMatchObject({ id: issued.id, status: 'disabled', balanceCents: 1500 })
    const again = await giftCards.disable(issued.id.toUpperCase())
    expect(again).toEqual(disabled)

    expect((await rejection(giftCards.redeem({ code: issued.code, amountCents: 1 }))).code).toBe(
      'card_disabled',
    )
    expect((await rejection(giftCards.refund({ cardId: issued.id, amountCents: 1 }))).code).toBe(
      'card_disabled',
    )
    expect(await giftCards.getByCode(issued.code)).toMatchObject({
      status: 'disabled',
      balanceCents: 1500,
    })
    expect(await giftCards.getTransactions(issued.id)).toHaveLength(2)
  })

  it('expiry: past expiresAt the card reads expired and refuses redeems and refunds', async () => {
    const issued = await giftCards.issue({
      amountCents: 2000,
      expiresAt: new Date(Date.now() + 60_000),
    })
    await giftCards.redeem({ code: issued.code, amountCents: 500 })

    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(Date.now() + 120_000)

    expect((await giftCards.getByCode(issued.code))?.status).toBe('expired')
    expect((await rejection(giftCards.redeem({ code: issued.code, amountCents: 1 }))).code).toBe(
      'card_expired',
    )
    expect((await rejection(giftCards.refund({ cardId: issued.id, amountCents: 1 }))).code).toBe(
      'card_expired',
    )
    vi.useRealTimers()
    expect(await balanceOf(issued)).toBe(1500)
  })

  it('refuses a redeem in another currency without charging', async () => {
    const issued = await giftCards.issue({ amountCents: 1000, currency: 'EUR' })
    const error = await rejection(
      giftCards.redeem({ code: issued.code, amountCents: 100, currency: 'usd' }),
    )
    expect(error.code).toBe('currency_mismatch')
    expect(error.message).toBe('This gift card is in EUR, not USD.')
    expect(await balanceOf(issued)).toBe(1000)
    const paid = await giftCards.redeem({ code: issued.code, amountCents: 100, currency: 'eur' })
    expect(paid.card.balanceCents).toBe(900)
  })

  it.each([
    ['zero', 0],
    ['a negative amount', -100],
    ['a float', 10.5],
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['an unsafe integer', Number.MAX_SAFE_INTEGER + 1],
  ])('rejects %s as invalid_amount everywhere and writes nothing', async (_label, amount) => {
    const issued = await issue(1000)
    await giftCards.redeem({ code: issued.code, amountCents: 100 })
    for (const call of [
      () => giftCards.issue({ amountCents: amount }),
      () => giftCards.redeem({ code: issued.code, amountCents: amount }),
      () => giftCards.refund({ cardId: issued.id, amountCents: amount }),
    ]) {
      expect((await rejection(call())).code).toBe('invalid_amount')
    }
    expect((await query('SELECT id FROM gift_cards')).rows).toHaveLength(1)
    expect(await giftCards.getTransactions(issued.id)).toHaveLength(2)
    expect(await balanceOf(issued)).toBe(900)
  })

  it('orders the ledger by sequence even when every entry has the same timestamp', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(Date.parse('2026-12-17T12:00:00.000Z'))
    const issued = await issue(3000)
    await giftCards.redeem({ code: issued.code, amountCents: 1000 })
    await giftCards.refund({ cardId: issued.id, amountCents: 500 })
    await giftCards.redeem({ code: issued.code, amountCents: 2500 })

    const ledger = await giftCards.getTransactions(issued.id)
    expect(ledger.map((entry) => [entry.type, entry.balanceAfterCents])).toEqual([
      ['issue', 3000],
      ['redeem', 2000],
      ['refund', 2500],
      ['redeem', 0],
    ])
    expect(new Set(ledger.map((entry) => entry.createdAt)).size).toBe(1)
  })

  it('the database itself refuses a negative balance (CHECK constraint)', async () => {
    const issued = await issue(100)
    await expect(
      query('UPDATE gift_cards SET balance_cents = $1 WHERE id = $2', [-1, issued.id]),
    ).rejects.toThrow()
    expect(await balanceOf(issued)).toBe(100)
  })

  it('stores SQL-looking input verbatim as data (every value is a parameter)', async () => {
    const payload = "'); DROP TABLE gift_cards; --"
    const issued = await giftCards.issue({ amountCents: 1000, metadata: { note: payload } })
    const { transaction } = await giftCards.redeem({
      code: issued.code,
      amountCents: 100,
      referenceId: payload,
      idempotencyKey: "k' OR '1'='1",
    })
    expect(transaction).toMatchObject({ referenceId: payload, idempotencyKey: "k' OR '1'='1" })
    expect((await giftCards.getByCode(issued.code))?.metadata).toEqual({ note: payload })
    expect(await giftCards.getTransactions(issued.id)).toHaveLength(2)
  })

  it('answers unknown and malformed card ids as unknown, without a database error', async () => {
    for (const cardId of [randomUUID(), 'not-a-uuid', "1' OR '1'='1"]) {
      expect((await rejection(giftCards.refund({ cardId, amountCents: 1 }))).code).toBe('not_found')
      expect((await rejection(giftCards.disable(cardId))).code).toBe('not_found')
      await expect(giftCards.getTransactions(cardId)).resolves.toEqual([])
    }
    expect(
      (await rejection(giftCards.redeem({ code: 'ZZZZ-ZZZZ-ZZZZ-ZZZZ-ZZZZ', amountCents: 1 })))
        .code,
    ).toBe('not_found')
  })

  it('retries a generated code that collides with an existing card', async () => {
    // 20 zero bytes always generate the code 2222-2222-2222-2222-2222.
    vi.mocked(randomBytes).mockImplementationOnce(() => Buffer.alloc(20, 0))
    const first = await issue(100)
    expect(first.code).toBe('2222-2222-2222-2222-2222')

    vi.mocked(randomBytes).mockClear()
    vi.mocked(randomBytes).mockImplementationOnce(() => Buffer.alloc(20, 0))
    const second = await issue(200)
    // One draw for the forced code that collided, one real draw for the retry.
    expect(vi.mocked(randomBytes)).toHaveBeenCalledTimes(2)
    expect(second.code).not.toBe(first.code)
    expect((await giftCards.getByCode(first.code))?.balanceCents).toBe(100)
    expect((await giftCards.getByCode(second.code))?.balanceCents).toBe(200)
  })
})
