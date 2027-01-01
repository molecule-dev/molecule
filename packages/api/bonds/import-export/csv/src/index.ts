/**
 * CSV import/export provider for molecule.dev.
 *
 * Implements the {@link ImportExportProvider} contract using pure TypeScript
 * CSV parsing/formatting and the bonded `@molecule/api-database` DataStore
 * for all database operations.
 *
 * @module
 * @example
 * ```typescript
 * import { setProvider } from '@molecule/api-import-export'
 * import { provider } from '@molecule/api-import-export-csv'
 *
 * // Wire the CSV provider at startup
 * setProvider(provider)
 * ```
 *
 * @remarks
 * ### Behavioral Guarantees
 *
 * - **Formula-safe CSV escaping (CWE-1236):** `formatCSV(rows, columns?, delimiter?)`
 *   prefixes a leading `'` on non-numeric cells starting with `=`, `+`, `-`, `@`, `\t`,
 *   or `\r` before RFC 4180 quoting while keeping genuine numbers and numeric strings
 *   (`-5`, `3.14`) untouched. Reuse `formatCSV()` for any CSV export of user-influenced
 *   data (such as audit logs); quoting delimiters alone is insufficient.
 * - **Bounded RFC 4180 parsing:** `parseCSV(text, delimiter?, maxRows?)` strips a
 *   leading UTF-8 BOM, ignores blank rows, and fails closed once data rows exceed
 *   `maxRows`.
 */

export * from './browser-guard.js'
export * from './csv.js'
export * from './provider.js'
export * from './types.js'
