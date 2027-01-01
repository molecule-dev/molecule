/**
 * Data import/export core interface for molecule.dev.
 *
 * Defines the abstract {@link ImportExportProvider} contract and convenience
 * functions for importing CSV/JSON data, exporting to CSV/JSON/Excel, and
 * tracking asynchronous import job status.
 *
 * @module
 * @example
 * ```typescript
 * import { setProvider, importCSV, exportJSON, getJobStatus } from '@molecule/api-import-export'
 * import { provider } from '@molecule/api-import-export-csv'
 *
 * // Wire the provider at startup
 * setProvider(provider)
 *
 * // Import CSV data
 * const result = await importCSV('users', csvBuffer, {
 *   mapping: { 'Full Name': 'name', 'Email Address': 'email' },
 *   skipDuplicates: true,
 * })
 *
 * // Export data as JSON
 * const rows = await exportJSON('users', {
 *   filters: [{ field: 'active', operator: 'eq', value: true }],
 *   columns: ['name', 'email'],
 * })
 *
 * // Check import job status
 * const status = await getJobStatus(result.jobId)
 * ```
 *
 * @remarks
 * ### Behavioral Guarantees
 *
 * - **Identical validation for preview and commit:** run the exact same row validator
 *   (`validateRow` / schema) on preview and commit so invalid rows are never silently
 *   written; whitelist `table` and filter columns server-side.
 * - **Scoped natural keys & chunked lookups:** scope natural-key lookups (email/SKU)
 *   and inserts by authenticated `user_id` / `tenant_id`, batching lookups with
 *   `operator: 'in'` per chunk so shared keys never overwrite another user's row.
 * - **`skipDuplicates` vs update/upsert:** `ImportOptions.skipDuplicates` skips
 *   colliding rows (`skippedRows`) without updating them; for create-or-update (upsert),
 *   run chunked lookups + `updateById`/`create` and report created/updated/skipped counts.
 * - **Bounded batch failure details:** report true `totalRows`/`importedRows`/`skippedRows`
 *   with a bounded window of 1-based `errors` (capped during validation); on mid-batch
 *   failure, report persisted counts instead of a bare `500`.
 *
 * ### Notes
 *
 * - **Wire the database first, and migrate the target table.** Providers
 *   persist through the bonded `@molecule/api-database` DataStore: bond it
 *   before `setProvider(...)`, and the `table` (with its columns) must already
 *   exist via your app's migrations. Imports do NOT create tables.
 * - **Never pass a client-supplied `table` (or raw filter fields) through.**
 *   `exportCSV(req.query.table)` is a full-database exfiltration hole.
 *   Whitelist the table server-side per endpoint, and ALWAYS add server-side
 *   owner scoping to the query (e.g. a `{ field: 'user_id', operator: 'eq',
 *   value: authenticatedUserId }` filter) so users can only export their own rows.
 * - Exports return the file CONTENT (`Buffer` for CSV/Excel, rows for JSON);
 *   the endpoint must set `Content-Type` / `Content-Disposition` itself for a
 *   download.
 * - Import failures are per-row (`result.errors`, 1-based row numbers) with
 *   `skippedRows` counted separately: surface them and do not report clean
 *   success when `importedRows < totalRows`.
 *
 * @e2e
 * Integration checklist: drive the real UI (live preview, no mocks), adapt
 * each item to this app's actual screens/flows, and check every box off one
 * by one. A box you can't check is an integration bug to fix, not a skip:
 * - [ ] Exporting from the UI downloads a file whose rows and columns match
 *   the data on screen (spot-check at least one row's values).
 * - [ ] Importing a valid file adds the records: they appear in the UI and
 *   survive a full reload.
 * - [ ] If the app surfaces column mapping, a file whose headers differ from
 *   the field names imports into the RIGHT fields via the mapping.
 * - [ ] A malformed file (wrong columns, broken rows) is rejected with a
 *   readable error: no silent partial import; per-row errors (if reported)
 *   are truthful.
 * - [ ] Re-importing the same file honors the app's duplicate policy (e.g.
 *   skip-duplicates does not double the rows).
 * - [ ] Round-trip integrity: export, then re-import the same file; values,
 *   encodings, and special characters come back unchanged.
 */

export * from './browser-guard.js'
export * from './provider.js'
export * from './types.js'
