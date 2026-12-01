/**
 * Password hashing provider for molecule.dev using `bcryptjs` by default.
 *
 * @remarks
 * The default install works with build scripts disabled. For servers that need
 * hashing off the JavaScript event loop, install `bcrypt@6` in the application.
 * The provider then uses the native addon's libuv threadpool. Both implementations
 * use the same cost and verify existing bcrypt hashes without migration.
 *
 * bcrypt semantics a consumer must know (identical in both implementations):
 *
 * - **Only the first 72 BYTES of a password are read** — passwords sharing the same
 *   first 72 bytes compare equal (multi-byte UTF-8 hits the cap sooner). Don't prepend
 *   long app-controlled prefixes before hashing.
 * - `compare()` returns `false` (never throws) for a malformed/non-bcrypt stored hash —
 *   an empty or corrupted `passwordHash` column is indistinguishable from a wrong
 *   password by design (no user enumeration). It throws a `TypeError` when
 *   passed `undefined`/`null` — that means a wiring bug (e.g. an OAuth-only account with
 *   no password hash), not a wrong password; guard those rows before calling.
 * - The default cost reads `SALT_ROUNDS`, clamped to 10–16: cost is EXPONENTIAL and
 *   bcrypt accepts absurd values (32 = hours per hash, silently).
 *
 * @example
 * ```typescript
 * import { setProvider } from '@molecule/api-password'
 * import { provider } from '@molecule/api-password-bcrypt'
 *
 * setProvider(provider) // cost reads SALT_ROUNDS (default 12, clamped 10-16)
 * ```
 *
 * @module
 */

export * from './browser-guard.js'
export * from './provider.js'
