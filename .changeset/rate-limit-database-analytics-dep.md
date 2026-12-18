---
'@molecule/api-rate-limit-database': patch
---

Move `@molecule/api-analytics` from `peerDependencies` to `dependencies` so installing the database rate-limit bond does not require an unbonded analytics core in consumer apps.
