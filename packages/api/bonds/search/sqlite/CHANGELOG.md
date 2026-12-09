# @molecule/api-search-sqlite

## 1.0.2

### Patch Changes

- Fix request validation, error handling, provider compatibility, and peer dependency ranges across API packages.

## 1.0.1

### Patch Changes

- Memoize SQLite search `createIndex()` per active database pool (invalidating on `deleteIndex()` and pool swaps), rate-limit article write routes in `scaffold-router.ts`, and clarify session-revocation purpose in `devices.sql`.

## 1.0.0

- Search documents in SQLite with FTS5 ranking, filters, facets, and highlighted snippets.
