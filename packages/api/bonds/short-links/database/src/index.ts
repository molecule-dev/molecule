/**
 * Database-backed URL shortener provider for molecule.dev.
 *
 * Stores short links and their clicks through the bonded
 * `@molecule/api-database` (Postgres, MySQL, SQLite, PGlite). Targets are
 * validated (only `http:` / `https:`), generated codes are
 * cryptographically random base62, every query is parameterized, and the
 * click counter is incremented atomically in the database.
 *
 * @example
 * ```typescript
 * import { createShortLink, resolveShortLink, setProvider } from '@molecule/api-short-links'
 * import { provider } from '@molecule/api-short-links-database'
 *
 * // Wire the provider at startup (tables: short_links, short_link_clicks).
 * setProvider(provider)
 *
 * // Or configure it: longer codes, extra reserved route words, no click log.
 * import { createProvider } from '@molecule/api-short-links-database'
 * setProvider(createProvider({ codeLength: 8, reservedCodes: ['pricing'], recordClicks: false }))
 *
 * const link = await createShortLink({ targetUrl: 'https://example.com/docs', createdBy: userId })
 * const hit = await resolveShortLink(link.code, { referrer: req.get('referer') })
 * ```
 *
 * @remarks
 * - **Requires its tables before first use.** This bond ships
 *   `src/__setup__/short-links.sql` (`short_links`, `short_link_clicks`, in
 *   Postgres dialect, which the SQLite and MySQL migrators translate).
 *   Molecule scaffolds replay the `.sql` files under `__setup__` on migrate;
 *   when adding this bond to an existing app, copy that file into
 *   `api/migrations/` unchanged. Never hand-write the schema: the bond's
 *   queries expect exactly those snake_case columns. With custom
 *   `tableName` / `clicksTableName`, rename the tables in your copy.
 * - **Wire the database bond first.** Every method goes through the bonded
 *   `@molecule/api-database` pool and DataStore; with none bonded, calls throw.
 * - **Counting is atomic and condition-checked.** `resolve()` runs one
 *   `UPDATE … SET clicks = clicks + 1 WHERE id = $1 AND active AND not
 *   expired`, so concurrent redirects never lose a count and a link
 *   deactivated or expiring mid-request is not counted. It then records a
 *   click row (referrer, user agent and country, stripped of control
 *   characters and truncated) unless `recordClicks: false`. `resolve()` also
 *   refuses (returns `null` for) a stored target that no longer passes
 *   `validateTargetUrl`, e.g. a row written by hand.
 * - **Generated codes** are 7 base62 characters by default (6 to 64 via
 *   `codeLength`), drawn without modulo bias from `node:crypto`; a taken code
 *   is retried with a fresh one up to `maxAttempts` times. A taken CUSTOM
 *   code throws `ShortLinkError('code_taken')` (409) instead.
 * - **Codes are case-sensitive.** On a database whose text comparison ignores
 *   case (MySQL's default collation), `aBc` and `abc` cannot both exist: the
 *   second create gets `code_taken`, and a lookup must use the exact case.
 * - `list()` pages newest first: `limit` defaults to 50 and is clamped to
 *   1..100; a non-numeric `limit` / `offset` (e.g. `Number(undefined)`)
 *   falls back to the default instead of failing.
 * - `delete()` removes the link's click rows, then the link.
 *
 * @module
 */

export * from './browser-guard.js'
export * from './provider.js'
export * from './types.js'
