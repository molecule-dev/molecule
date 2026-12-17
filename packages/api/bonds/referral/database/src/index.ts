/**
 * Database-backed referral provider for molecule.dev.
 *
 * Stores referral codes and referred signups through the bonded
 * `@molecule/api-database` (Postgres, MySQL, SQLite, PGlite). Generated codes
 * are cryptographically random, every query is parameterized, a code's use
 * limit is enforced by one atomic conditional `UPDATE`, and the fraud rules
 * are enforced in code AND in the schema: no self-referral, at most one
 * referral per new user, no use of an inactive, expired or used-up code.
 *
 * @example
 * ```typescript
 * import { attributeReferralSignup, createReferralCode, setProvider } from '@molecule/api-referral'
 * import { provider } from '@molecule/api-referral-database'
 *
 * // Wire the provider at startup (tables: referral_codes, referral_attributions).
 * setProvider(provider)
 *
 * // Or configure it: longer codes, a different reward currency.
 * import { createProvider } from '@molecule/api-referral-database'
 * setProvider(createProvider({ codeLength: 10, defaultCurrency: 'EUR' }))
 *
 * const mine = await createReferralCode({ userId, maxUses: 50 })
 * await attributeReferralSignup({ code: req.body.referralCode, refereeId: newUser.id })
 * ```
 *
 * @remarks
 * - **Requires its tables before first use.** This bond ships
 *   `src/__setup__/referral.sql` (`referral_codes`, `referral_attributions`,
 *   in Postgres dialect, which the SQLite and MySQL migrators translate).
 *   Molecule scaffolds replay the `.sql` files under `__setup__` on migrate;
 *   when adding this bond to an existing app, copy that file into
 *   `api/migrations/` unchanged. Never hand-write the schema: the bond's
 *   queries expect exactly those snake_case columns, and the schema's
 *   `UNIQUE (referee_id)` and `CHECK (referrer_id <> referee_id)` are the
 *   last line of the fraud rules. With custom `codesTableName` /
 *   `attributionsTableName`, rename the tables in your copy.
 * - **Wire the database bond first, and use one with transactions.**
 *   `attributeSignup()` counts the code use and inserts the attribution in
 *   one `withTransaction()`, so a refused duplicate never consumes a use.
 *   Postgres, MySQL, SQLite and PGlite support it; Cloudflare D1 does not,
 *   and `attributeSignup()` throws there.
 * - **Use limits hold under concurrency.** The use is one
 *   `UPDATE … SET uses = uses + 1 WHERE id = $1 AND active AND (max_uses IS
 *   NULL OR uses < max_uses) AND not expired`: with `maxUses: 3`, ten
 *   simultaneous signups get exactly three attributions and seven
 *   `code_exhausted` errors. Status moves are conditional the same way
 *   (`… WHERE status = 'qualified'` for `markRewarded()`), so of two
 *   concurrent calls exactly one succeeds.
 * - **Generated codes** are 8 characters (6 to 32 via `codeLength`) from
 *   `REFERRAL_CODE_ALPHABET`, the digits and upper-case letters without
 *   `0`, `O`, `1` and `I`, drawn without bias from `node:crypto`. A taken
 *   code is retried with a fresh one up to `maxAttempts` times; a taken
 *   CUSTOM code throws `ReferralError('code_taken')` (409).
 * - `listCodes()` returns a user's newest `MAX_LISTED_CODES` (100) codes.
 *   A reward without `currency` is stored in `defaultCurrency` (`USD`).
 *   A row whose `status` was edited to a value this bond never writes reads
 *   as `rejected`.
 *
 * @module
 */

export * from './browser-guard.js'
export * from './codes.js'
export * from './provider.js'
export * from './types.js'
