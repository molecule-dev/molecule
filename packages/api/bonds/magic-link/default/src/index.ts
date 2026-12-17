/**
 * Default magic-link provider for molecule.dev.
 *
 * Issues 256-bit single-use sign-in tokens (`randomBytes(32)`, base64url),
 * stores only their SHA-256 hash, compares hashes in constant time and
 * consumes a token with one atomic conditional update, so a token verifies
 * exactly once. Links live in your database through the bonded
 * `@molecule/api-database` (Postgres, MySQL, SQLite, PGlite), or in memory
 * for a single-process app or tests.
 *
 * @example
 * ```typescript
 * import { issueMagicLink, setProvider, verifyAndConsumeMagicLink } from '@molecule/api-magic-link'
 * import { provider } from '@molecule/api-magic-link-default'
 *
 * // Wire the provider at startup, after the database bond (table: magic_links).
 * setProvider(provider)
 *
 * // Or configure it: shorter default lifetime, custom table.
 * import { createDatabaseStore, createProvider } from '@molecule/api-magic-link-default'
 * setProvider(createProvider({ defaultTtlSeconds: 600, store: createDatabaseStore({ tableName: 'login_links' }) }))
 *
 * // Tests or a single-process app without a database: keep links in memory.
 * import { createMemoryStore } from '@molecule/api-magic-link-default'
 * setProvider(createProvider({ store: createMemoryStore() }))
 *
 * const issued = await issueMagicLink({ email: 'ada@example.com', redirectTo: '/dashboard' })
 * await sendEmail({ to: issued.email, text: `${APP_ORIGIN}/auth/magic-link#token=${issued.token}` })
 * const result = await verifyAndConsumeMagicLink(tokenFromThePage)
 * ```
 *
 * @remarks
 * - **Requires its table before first use.** This bond ships
 *   `src/__setup__/magic-links.sql` (`magic_links`, in Postgres dialect,
 *   which the SQLite and MySQL migrators translate). Molecule scaffolds
 *   replay the `.sql` files under `__setup__` on migrate; when adding this
 *   bond to an existing app, copy that file into `api/migrations/`
 *   unchanged. Never hand-write the schema: the queries expect exactly those
 *   snake_case columns. With a custom `tableName`, rename the table and its
 *   indexes in your copy. A missing table throws an error naming the file.
 * - **The default `provider` needs a bonded database.** With no pool bonded
 *   through `@molecule/api-database`, `issue()` throws and names both fixes.
 *   It never falls back to memory on its own: links kept in one
 *   process read as `invalid` on every other instance and vanish on restart.
 *   Opt in with `createProvider({ store: createMemoryStore() })` only for a
 *   single process or tests; the memory store keeps at most `maxEntries`
 *   (10,000) links and drops expired, then used, then the oldest first.
 * - **Nothing secret is stored.** The store holds the token's SHA-256 hash,
 *   never the token; a database leak yields no usable link. The plaintext
 *   token exists only on the object `issue()` returns, as a non-enumerable
 *   property `res.json()` and `console.log()` leave out.
 * - **Verify checks, in order:** token shape (43 base64url characters), a
 *   stored hash that matches in constant time (`invalid`), already consumed
 *   (`used`), past its expiry (`expired`), then the atomic consume. A
 *   consumed link keeps answering `used` until it expires and
 *   `pruneExpired()` deletes it.
 * - **Input rules** come from `@molecule/api-magic-link`: the email is
 *   trimmed and lowercased and must be one plain address; `redirectTo` must
 *   be a same-origin path (`''` means none); `ttlSeconds` defaults to
 *   `defaultTtlSeconds` (900) and is capped to 3600; `userId` is a printable
 *   string up to 255 characters; `metadata` is a plain JSON object up to
 *   16,384 characters. Bad input throws `MagicLinkError` (400).
 * - **Schedule `pruneExpired()`** (e.g. hourly). Expired rows are never read
 *   as valid, but nothing else deletes them.
 * - **Custom stores** implement `MagicLinkStore`; `consume()` must mark the
 *   link used only if it is unused and unexpired, atomically.
 *
 * @module
 */

export * from './browser-guard.js'
export * from './provider.js'
export * from './stores.js'
export * from './tokens.js'
export * from './types.js'
