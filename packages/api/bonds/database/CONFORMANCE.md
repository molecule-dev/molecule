# Database bond conformance

Every database bond (`sqlite`, `postgresql`, `pglite`, `mysql`, `d1`, `duckdb`, `motherduck`) shares a conformance contract covering:

- Parameter binding (`$1` ↔ `?`) outside SQL string literals, dollar-quoted strings, comments, and `::` casts.
- Transaction atomicity, rollback on thrown errors, nested/error-path cleanup, and sanitized `trackBondFailure` telemetry.
- SQLite pragmas (`foreign_keys = ON`, `WAL`, `busy_timeout`), `RETURNING` support, and driver error-code preservation.

## What the tests cover

| Provider              | Binding and transaction checks                                                                                                                                                                                                                                                                                                       |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| SQLite                | Binds repeated and reordered parameters outside literals, quoted identifiers and comments. File databases enable foreign keys and WAL by default and use a 5,000 ms busy timeout. Tests read the pragmas back, check insert/update/delete `RETURNING` and inspect unique and foreign-key error codes, including a failure at commit. |
| D1                    | Shares SQLite's placeholder conversion. Returns affected rows and preserves the binding's original error and cause. Interactive transactions fail before the callback runs. The pool tests use a SQLite-backed D1 binding. Atomic batch rollback is also verified with Cloudflare's local D1 runtime.                                |
| PostgreSQL and PGlite | Use PostgreSQL's native numbered parameters, dollar quoting and casts. Tests cover callback rollback, abandoned transactions, released handles and column metadata after a rolled-back schema change.                                                                                                                                |
| MySQL                 | Uses native prepared statements for bound values. Tests exercise executable version comments, session-specific quote escapes, repeated parameters, abandoned transactions and restoration of autocommit.                                                                                                                             |
| DuckDB and MotherDuck | Share the native DuckDB binder and transaction implementation. Tests cover quoted markers, casts, failed transaction boundaries, released handles and `RETURNING`. MotherDuck tests use a local DuckDB instance and injected driver failures.                                                                                        |

Failure-path tests check that database errors remain inspectable by callers and
that `trackBondFailure` receives the operation and error classification without
the SQL or bound values.

## Running the suites

Use disposable databases for the server-backed suites. Set
`MOLECULE_TEST_POSTGRESQL_URL` and `MOLECULE_TEST_MYSQL_URL` to connection
URLs. Without a URL the corresponding live tests are skipped.

Run `npm run build && npm test` from each package directory. Build SQLite
before D1 and DuckDB before MotherDuck so each tests the current dependency.
