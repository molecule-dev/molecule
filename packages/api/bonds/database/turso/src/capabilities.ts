/**
 * Turso's SQL capability declaration — what this provider can honour from the
 * PostgreSQL-dialect setup library.
 *
 * `@molecule/api-database` defines the contract (`SqlCapabilities`); the same
 * data is mirrored into this package's `mlcl/registry.json` entry so the CLI can
 * preflight a resource selection without a Turso account.
 *
 * Turso runs libSQL, a fork of the SQLite engine, so the support values are the
 * SQLite bond's. The notes are this provider's own: foreign-key enforcement is
 * per connection in SQLite and every Hrana stream is a new connection, so the
 * bond opens each stream with `PRAGMA foreign_keys = ON` rather than relying on
 * the server's default.
 *
 * The engine behaviour behind these values is exercised by this package's tests
 * on a real SQLite engine behind a Hrana server; the hosted Turso service itself
 * was not contacted by them.
 *
 * @module
 */

import type { SqlCapabilities } from '@molecule/api-database'

/**
 * What the Turso provider supports from PostgreSQL-dialect migrations.
 */
export const sqlCapabilities: SqlCapabilities = {
  'fk-referential-action': {
    support: 'native',
    note:
      'Turso runs the SQLite engine, which enforces ON DELETE/ON UPDATE actions once foreign ' +
      'keys are on; this bond opens every stream with `PRAGMA foreign_keys = ON` (unless ' +
      '`foreignKeys: false` is configured), so enforcement does not depend on the server default.',
  },
  'partial-index': {
    support: 'native',
    note: 'Turso runs the SQLite engine and supports partial indexes; the statement applies as written.',
  },
  'unique-partial-index': {
    support: 'native',
    note:
      'Turso runs the SQLite engine and supports UNIQUE partial indexes; only rows matching the ' +
      'predicate are constrained.',
  },
}
