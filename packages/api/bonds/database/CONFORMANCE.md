# Database bond conformance audit

Work in /home/l/Repos/molecule on branch astra/database-bonds-conformance touching ONLY packages/api/bonds/database/ (sqlite, postgresql, pglite, mysql, d1, duckdb, motherduck).

Audit all 7 database bonds for:

- [ ] P1. Placeholder translation ($1 ↔ ?) edge cases inside SQL string literals, dollar-quoted strings, comments, and :: casts.
- [ ] P2. Transaction atomicity, rollback on thrown errors, nested/error-path cleanup, and trackBondFailure telemetry coverage.
- [ ] P3. SQLite pragmas (foreign_keys = ON, WAL mode, busy_timeout), RETURNING handling, and error-code preservation (e.g. unique/FK constraint errors remaining inspectable by callers).
- [ ] P4. Add a comprehensive conformance/regression test suite, run npm run build && npm test across all 7 bonds, and commit cleanly on astra/database-bonds-conformance.

SQLite and D1 share a placeholder converter. PostgreSQL and PGlite use native
PostgreSQL parameters. DuckDB and MotherDuck use the same DuckDB driver.
MySQL translates positional parameters for mysql2.
