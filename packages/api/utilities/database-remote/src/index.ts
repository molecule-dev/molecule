/**
 * `@molecule/api-database-remote` — connect to USER-supplied databases
 * (Postgres / MySQL / SQLite) for inspection, schema browsing, and ad-hoc
 * query execution.
 *
 * This is **distinct** from `@molecule/api-database` (the app's own
 * abstract DataStore). That package is the singleton bond category for the
 * application's primary persistence; this package is a separate driver
 * pool keyed by a user-supplied connection string, intended for the
 * `database-admin` flagship app and similar features where end-users
 * register external databases to browse.
 *
 * Why the split:
 * - The app's DataStore is wired once at startup with a single fixed
 *   connection. A user-facing database explorer must support N parallel
 *   connections, each opened lazily, each with its own readonly /
 *   timeout / pool-size policy.
 * - The DataStore exposes high-level CRUD (`findOne`, `findMany`, …);
 *   this utility exposes the low-level surface a UI needs
 *   (`listSchemas`, `listTables`, `describeTable`, raw `runQuery`).
 *
 * Security:
 * - **A server URL is read as a server address and nothing else.** The host
 *   is judged, the driver dials the checked address, and any other setting in
 *   the URL is refused (`invalid-config`): a `host=` setting would move the
 *   target, an `sslkey=` would make the driver read a file on this machine,
 *   and a path for a host would open a Unix socket.
 * - **A server is connected only when its host resolves to public
 *   addresses.** A private, loopback or link-local address is refused
 *   (`refused-target`), so a person registering a database cannot reach this
 *   machine or your network. For a tool whose users may browse databases
 *   inside your own network, pass `allowPrivateNetworks: true` to
 *   {@link connectRemote}.
 * - **A SQLite file is opened only inside a directory the app named**
 *   (`sqliteRoots`), and never before one is named.
 * - `runQuery(sql, params)` requires parameterized SQL — never interpolate
 *   user input into the SQL string.
 * - `readonly: true` adds a defence-in-depth keyword sniff (rejects
 *   `INSERT` / `UPDATE` / `DELETE` / DDL). Production deployments should
 *   ALSO connect with a read-only DB role.
 * - Per-query `timeoutMs` and `maxRows` caps protect against runaway
 *   queries; defaults are 30s / 1000 rows.
 *
 * Network reality: connections are raw TCP from the API process to the
 * user-supplied host (5432 / 3306 by default) — they do NOT traverse
 * HTTP_PROXY-style egress proxies. In deployments with default-deny egress
 * (e.g. molecule.dev sandboxes, where only HTTP(S) via the egress proxy is
 * permitted), remote Postgres/MySQL connections fail at connect with a
 * timeout ({@link RemoteDbError} code `connection-failed`). Direct outbound
 * TCP to the database host/port must be allowed for this package to work;
 * SQLite is exempt (local file path, no network).
 *
 * Drivers (`pg`, `mysql2`, `better-sqlite3`) are declared as **optional**
 * peer dependencies and lazy-loaded — only install the engines you need.
 *
 * Locale bonds are intentionally not used — error messages on the thrown
 * {@link RemoteDbError} are developer-facing English (handler-error
 * pattern). Map `error.code` to translated user-facing strings in the
 * calling handler.
 *
 * @example
 * ```ts
 * import { connectRemote } from '@molecule/api-database-remote'
 *
 * const db = await connectRemote({
 *   url: `postgresql://reader:${process.env.ANALYTICS_DB_PASSWORD}@db.example.com/analytics`,
 *   type: 'postgresql',
 *   readonly: true,
 * })
 *
 * const schemas = await db.listSchemas()
 * const tables = await db.listTables('public')
 * const schema = await db.describeTable('public', 'users')
 *
 * const result = await db.runQuery(
 *   'SELECT * FROM users WHERE created_at > $1',
 *   [new Date('2024-01-01')],
 *   { timeoutMs: 5_000, maxRows: 100 },
 * )
 *
 * await db.disconnect()
 * ```
 *
 * @module
 */

export * from './browser-guard.js'
export * from './connect.js'
export * from './driverTypes.js'
export * from './keywords.js'
export * from './mysql-client.js'
export * from './pg-client.js'
export * from './sqlite-client.js'
export * from './target.js'
export * from './types.js'
