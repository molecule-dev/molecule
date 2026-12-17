/**
 * Database-backed gift card provider for molecule.dev.
 *
 * Stores gift cards and their ledger through the bonded
 * `@molecule/api-database` (Postgres, MySQL, SQLite, PGlite). Codes are
 * 20 random characters stored only as a SHA-256 hash plus their last 4
 * characters, amounts are positive integer cents, every balance change is
 * one atomic conditional `UPDATE` plus a ledger row in the same transaction,
 * and `redeem` / `refund` honor idempotency keys.
 *
 * @example
 * ```typescript
 * import { issueGiftCard, redeemGiftCard, setProvider } from '@molecule/api-store-credit'
 * import { provider } from '@molecule/api-store-credit-database'
 *
 * // Wire the provider at startup (tables: gift_cards, gift_card_transactions).
 * setProvider(provider)
 *
 * // Or configure it: other table names, another default currency.
 * import { createProvider } from '@molecule/api-store-credit-database'
 * setProvider(createProvider({ defaultCurrency: 'EUR' }))
 *
 * const card = await issueGiftCard({ amountCents: 5000, recipientEmail })
 * // card.code === '7KQM-3XWD-9TPA-HC4N-B2RF' — deliver it now; it is never readable again.
 *
 * await redeemGiftCard({
 *   code: req.body.code,
 *   amountCents: 1999,
 *   currency: order.currency,
 *   referenceId: order.id,
 *   idempotencyKey: `redeem:${order.id}`,
 * })
 * ```
 *
 * @remarks
 * - **Requires its tables before first use.** This bond ships
 *   `src/__setup__/gift-cards.sql` (`gift_cards`, `gift_card_transactions`,
 *   in Postgres dialect, which the SQLite and MySQL migrators translate).
 *   Molecule scaffolds replay the `.sql` files under `__setup__` on migrate;
 *   when adding this bond to an existing app, copy that file into
 *   `api/migrations/` unchanged. Never hand-write the schema: the queries
 *   expect exactly those snake_case columns, and its `CHECK` constraints
 *   (no negative balance) and `UNIQUE` keys (code hash, idempotency key,
 *   ledger sequence) are part of the integrity guarantee. With custom
 *   `tableName` / `transactionsTableName`, rename the tables in your copy.
 * - **Wire the database bond first, and it must support transactions.**
 *   Every balance change runs in `withTransaction()` from
 *   `@molecule/api-database`, so Cloudflare D1 (no interactive
 *   transactions) is not supported.
 * - **A leaked database cannot be spent.** Only `SHA-256(normalized code)`
 *   and the last 4 characters are stored. Codes are 20 characters from
 *   `GIFT_CARD_CODE_ALPHABET` (32 symbols, no `0`/`O`/`1`/`I`), so 80 random
 *   bits stay unknown even with the last 4 in hand. Lookups ignore case,
 *   spaces and hyphens.
 * - **Double-spends are impossible.** `redeem()` runs
 *   `UPDATE … SET balance_cents = balance_cents - $1 … WHERE id = $2 AND
 *   status = 'active' AND balance_cents >= $1 AND not expired`: the check and
 *   the change are one statement, so two concurrent redemptions cannot both
 *   pass it. The ledger row is written in the same transaction, numbered by
 *   a per-card `sequence_number` that is `UNIQUE` with the card id.
 * - **Idempotency keys are `UNIQUE` in the ledger.** A retry with a seen key
 *   replays the stored entry (and moves no money); a concurrent twin that
 *   loses the race rolls back and replays the winner's entry; a key reused
 *   for a different card, amount, reference or operation throws
 *   `idempotency_conflict`. An empty-string key is refused, not ignored.
 * - **Refunds only give back what was spent:** the balance can never rise
 *   above `initialBalanceCents` (`refund_exceeds_redeemed`). A refund makes
 *   a `depleted` card `active` again; `disabled` and `expired` cards refuse
 *   both redeems and refunds.
 * - **Expiry is checked at the moment of use.** `status` reads `expired` as
 *   soon as `expiresAt` passes; nothing needs to sweep the table.
 * - Card ids that are not UUIDs are answered as unknown (`not_found`, or an
 *   empty ledger) without a query.
 *
 * @module
 */

export * from './browser-guard.js'
export * from './codes.js'
export * from './provider.js'
export * from './types.js'
