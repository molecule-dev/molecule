# @molecule/api-rate-limit-database

## 1.0.1

### Patch Changes

- Move `@molecule/api-analytics` from `peerDependencies` to `dependencies` so installing the database rate-limit bond does not require an unbonded analytics core in consumer apps.

## 1.0.0

### Major Changes

- Initial release of the SQL database-backed rate-limit provider implementing `@molecule/api-rate-limit` on top of `@molecule/api-database` with per-bucket window/max persistence, transactional PostgreSQL advisory locking with non-PostgreSQL savepoint fallback, configurable fail-closed/fail-open handling, failure telemetry, and expired-bucket pruning.
