/**
 * Zero-dependency email verification provider for molecule.dev.
 *
 * Implements `@molecule/api-email-verification` on Node's built-in
 * `node:crypto`, storing tokens in the bonded `@molecule/api-database` pool
 * (or in process memory until one is bonded, or in any
 * {@link EmailVerificationStore} you pass).
 *
 * @example
 * ```typescript
 * import { setProvider } from '@molecule/api-email-verification'
 * import { provider } from '@molecule/api-email-verification-default'
 *
 * // Bond once at startup, after the database. Tokens last 24 hours.
 * setProvider(provider)
 * ```
 *
 * @example
 * ```typescript
 * import { pruneExpiredEmailVerifications, setProvider } from '@molecule/api-email-verification'
 * import {
 *   createDatabaseEmailVerificationStore,
 *   createProvider,
 * } from '@molecule/api-email-verification-default'
 *
 * // A shorter default lifetime and an explicit table (create it with
 * // getEmailVerificationMigrationSql('account_email_tokens') in a migration).
 * setProvider(
 *   createProvider({
 *     ttlSeconds: 2 * 60 * 60,
 *     store: createDatabaseEmailVerificationStore({ table: 'account_email_tokens' }),
 *   }),
 * )
 *
 * // Delete expired rows hourly.
 * setInterval(() => void pruneExpiredEmailVerifications(), 60 * 60 * 1000).unref()
 * ```
 *
 * @remarks
 * - **Tokens.** 32 bytes from `randomBytes()` (256 bits), base64url-encoded
 *   (43 characters). Only `SHA-256(token)` is stored, as 64 hex characters;
 *   the record found by that hash is re-checked with `timingSafeEqual`.
 *   Input that is not exactly a 43-character base64url string (after
 *   trimming) is rejected as `'invalid'` without touching the store.
 * - **Newest link wins.** `issue()` marks every earlier pending token of the
 *   same user and purpose superseded, in the same transaction as the insert;
 *   `verify()` also refuses a token when a newer pending one exists, which
 *   covers two concurrent `issue()` calls and databases without interactive
 *   transactions (Cloudflare D1). An old link — to an earlier email-change
 *   address, say — reports `'superseded'` and can never be replayed.
 * - **Single use.** Consumption is one conditional `UPDATE … WHERE used_at IS
 *   NULL AND superseded_at IS NULL AND expires_at > now`; exactly one of any
 *   number of concurrent `verify()` calls gets `valid: true`, the others
 *   `'used'`.
 * - **Lifetime.** 24 hours by default (`ttlSeconds` on `createProvider()` or
 *   per `issue()`), whole SECONDS from 1 to 30 days — a value in
 *   milliseconds throws a `RangeError` instead of minting a years-long link.
 * - **Input checks.** `issue()` throws a `TypeError` for a blank `userId`
 *   (or one over 255 characters), an `email` that is not one
 *   `local@domain` address of at most 254 characters with no spaces, or an
 *   unknown `purpose`. The address is stored exactly as given: normalize it
 *   the way your users table does first, so `result.email` compares equal.
 * - **Storage.** Run the shipped `src/__setup__/email-verifications.sql`
 *   (PostgreSQL dialect; every molecule database bond translates it), or
 *   `getEmailVerificationMigrationSql(table)` for another table. Timestamps
 *   are epoch-millisecond `BIGINT`s. Without a bonded database the default
 *   store keeps tokens in memory and, under `NODE_ENV=production`, logs a
 *   warning once; pass `createMemoryEmailVerificationStore()` to choose memory
 *   on purpose.
 * - **Revocation and pruning.** `revokeForUser()` deletes the user's rows
 *   (all of them, so no old address lingers) and returns how many were still
 *   redeemable; `pruneExpired()` deletes every expired row.
 *
 * @module
 */

export * from './auto-store.js'
export * from './browser-guard.js'
export * from './database-store.js'
export * from './memory-store.js'
export * from './provider.js'
export * from './tokens.js'
export * from './types.js'
