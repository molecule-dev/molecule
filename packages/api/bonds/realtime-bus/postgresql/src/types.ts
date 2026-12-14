/**
 * Type definitions for the PostgreSQL `LISTEN`/`NOTIFY` realtime bus provider.
 *
 * @module
 */

import type { ClientConfig, PoolConfig } from 'pg'

/**
 * Minimal query runner interface satisfied by `pg.Pool`, `pg.Client`, or a
 * custom test double.
 */
export interface PostgresQueryRunner {
  query(text: string, values?: unknown[]): Promise<unknown>
}

/**
 * Minimal notification payload emitted by a `pg.Client` `'notification'` event.
 */
export interface PostgresNotification {
  channel: string
  payload?: string
}

/**
 * Minimal dedicated `pg.Client` surface used for `LISTEN` subscriptions.
 */
export interface PostgresListenClient extends PostgresQueryRunner {
  connect(): Promise<unknown>
  end(): Promise<unknown>
  on(event: 'notification', listener: (msg: PostgresNotification) => void): unknown
  on(event: 'error', listener: (err: Error) => void): unknown
  on(event: 'end', listener: () => void): unknown
  removeAllListeners?(event?: string): unknown
}

/**
 * Configuration options for `@molecule/api-realtime-bus-postgresql`.
 */
export interface PostgresRealtimeBusConfig {
  /**
   * PostgreSQL `LISTEN`/`NOTIFY` channel name. Must be a valid unquoted
   * PostgreSQL identifier (`/^[a-zA-Z_][a-zA-Z0-9_]{0,62}$/`).
   *
   * @defaultValue `'molecule_realtime'`
   */
  channel?: string

  /**
   * PostgreSQL connection string (defaults to `process.env.DATABASE_URL` when
   * neither `connectionString`, `clientConfig`, nor `clientFactory` is passed).
   */
  connectionString?: string

  /**
   * Extra `pg.ClientConfig` options forwarded to created connections (e.g.
   * `ssl`, `host`, `port`, `user`, `password`, `database`).
   */
  clientConfig?: ClientConfig

  /**
   * Extra `pg.PoolConfig` options used when creating the default publish pool
   * (ignored when `pool` is supplied).
   */
  poolConfig?: PoolConfig

  /**
   * Existing `pg.Pool` (or query runner) to execute `SELECT pg_notify($1, $2)`
   * through. Caller-supplied pools are never closed by `bus.close()`.
   */
  pool?: PostgresQueryRunner

  /**
   * Optional factory creating the dedicated `LISTEN` client (primarily for
   * custom connection setup or deterministic unit testing).
   */
  clientFactory?: () => PostgresListenClient

  /**
   * Initial reconnect delay in milliseconds after the `LISTEN` connection
   * drops unexpectedly. Doubles on consecutive failures up to
   * `maxReconnectDelayMs`.
   *
   * @defaultValue `500`
   */
  reconnectDelayMs?: number

  /**
   * Maximum reconnect backoff delay in milliseconds.
   *
   * @defaultValue `30_000`
   */
  maxReconnectDelayMs?: number

  /**
   * Maximum allowed UTF-8 byte length for a serialized `NOTIFY` payload.
   * PostgreSQL enforces an 8,000-byte limit by default.
   *
   * @defaultValue `8000`
   */
  maxPayloadBytes?: number

  /**
   * Optional callback invoked each time the dedicated `LISTEN` connection
   * succeeds (both on the initial subscription with `reconnected: false` and
   * after every reconnect with `reconnected: true`), so callers can drain or
   * catch up on events emitted while disconnected.
   */
  onListening?: (info: { channel: string; reconnected: boolean }) => void | Promise<void>

  /**
   * When `true`, an initial `subscribe()` connection failure does not reject or
   * drop the handler: the bus keeps the subscription registered, logs a warning,
   * and enters the exponential reconnect backoff loop automatically.
   *
   * @defaultValue `false`
   */
  retryInitialConnect?: boolean
}
