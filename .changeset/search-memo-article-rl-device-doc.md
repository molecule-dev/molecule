---
'@molecule/api-search-sqlite': patch
'@molecule/api-resource-article': patch
'@molecule/api-resource-device': patch
---

Memoize SQLite search `createIndex()` per active database pool (invalidating on `deleteIndex()` and pool swaps), rate-limit article write routes in `scaffold-router.ts`, and clarify session-revocation purpose in `devices.sql`.
