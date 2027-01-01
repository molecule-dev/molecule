/**
 * Database-backed audit provider for molecule.dev.
 *
 * Persists audit trail entries using the abstract `DataStore` from
 * `@molecule/api-database`. Supports filtering, pagination, and export
 * to CSV or JSON.
 *
 * @module
 * @example
 * ```typescript
 * import { setProvider } from '@molecule/api-audit'
 * import { provider } from '@molecule/api-audit-database'
 *
 * setProvider(provider)
 * ```
 *
 * @remarks
 * ### Behavioral Guarantees
 *
 * - **Wire database bond first:** every method calls `@molecule/api-database` (`create`, `findMany`, `count`), which throws if no database provider is bonded.
 * - **Required core columns:** `audit_log` (`config.tableName`) is not auto-created; migrate `id` PK, `actor`, `action`, `resource`, and `timestamp` (ISO-8601 TIMESTAMPTZ/TEXT) all NOT NULL.
 * - **Optional nullable columns:** include nullable columns `resource_id` TEXT NULL, `details` TEXT NULL (JSON string), `ip` TEXT NULL, and `user_agent` TEXT NULL on `audit_log`.
 * - **Formula-safe CSV export (CWE-1236):** `export(query, 'csv')` prefixes non-numeric `=`, `+`, `-`, `@`, `\t`, `\r` cells with `'` before RFC 4180 quoting; use `formatCSV()` for custom layouts.
 * - **Export safety:** enforce admin-only access, bound export date ranges, record an `audit.export` entry before returning records, and set `Cache-Control: private, no-store`.
 */

export * from './browser-guard.js'
export * from './provider.js'
export * from './types.js'
