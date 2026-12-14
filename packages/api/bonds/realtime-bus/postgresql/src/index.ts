/**
 * PostgreSQL `LISTEN`/`NOTIFY` cross-instance realtime bus provider for molecule.dev.
 *
 * Implements {@link RealtimeBus} from `@molecule/api-realtime` so multiple API
 * instances share broadcasts, targeted sends, and forced user/client
 * disconnects without introducing an extra broker when PostgreSQL is already in
 * the stack.
 *
 * @example
 * ```typescript
 * import { setRealtimeBus } from '@molecule/api-realtime'
 * import { createProvider } from '@molecule/api-realtime-bus-postgresql'
 *
 * setRealtimeBus(createProvider({ connectionString: process.env.DATABASE_URL }))
 * ```
 *
 * @remarks
 * - **8,000-byte payload limit.** PostgreSQL `NOTIFY` rejects payloads over
 *   8,000 UTF-8 bytes; `publish()` validates the serialized byte length up
 *   front and throws a `RangeError` rather than failing silently. Keep
 *   realtime bus events compact (e.g. change notifications or IDs) and fetch
 *   large bodies over HTTP.
 * - **Dedicated `LISTEN` connection.** Subscriptions use a dedicated
 *   `pg.Client` (never borrowed from a transaction pooler like PgBouncer in
 *   transaction mode) and automatically reconnect and re-`LISTEN` with
 *   exponential backoff on disconnects. Pass `onListening` to observe initial
 *   connects and reconnects, and `retryInitialConnect: true` to survive a
 *   transient DB outage during server boot.
 * - **Verify-by-default TLS.** When `ssl` is omitted, remote URLs verify
 *   certificates against the system CA store (or `PGSSLROOTCERT`) and local /
 *   `sslmode=disable` URLs disable TLS, matching `@molecule/api-database-postgresql`.
 * - **Caller-owned pools stay open.** Passing `{ pool }` reuses your existing
 *   pool for `pg_notify($1, $2)` calls and leaves its lifecycle untouched on
 *   `close()`.
 *
 * @module
 */

export * from './browser-guard.js'
export * from './provider.js'
export * from './ssl.js'
export * from './types.js'
