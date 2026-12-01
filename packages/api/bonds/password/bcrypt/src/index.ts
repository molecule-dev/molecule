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
 * - New passwords can contain up to 72 UTF-8 bytes. Longer inputs throw a
 *   `RangeError` on hash. Standard bcrypt hashes store no input length.
 *   Verification retains bcrypt's legacy behavior for existing accounts:
 *   inputs with the same first 72 bytes match the same hash.
 * - `compare()` returns `false` (never throws) for a malformed/non-bcrypt stored hash —
 *   an empty or corrupted `passwordHash` column is indistinguishable from a wrong
 *   password by design (no user enumeration). It throws a `TypeError` when
 *   passed `undefined`/`null` — that means a wiring bug (e.g. an OAuth-only account with
 *   no password hash), not a wrong password; guard those rows before calling.
 * - The default cost reads `SALT_ROUNDS`, clamped to 10–16. An explicit cost
 *   must be an integer from 4 to 16. Values below 10 are intended for test fixtures.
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
