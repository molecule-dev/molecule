# @molecule/api-rate-limit-database

## 1.0.0

### Major Changes

- Initial release of the SQL database-backed rate-limit provider implementing `@molecule/api-rate-limit` on top of `@molecule/api-database` with per-bucket window/max persistence, transactional PostgreSQL advisory locking with non-PostgreSQL savepoint fallback, configurable fail-closed/fail-open handling, failure telemetry, and expired-bucket pruning.
