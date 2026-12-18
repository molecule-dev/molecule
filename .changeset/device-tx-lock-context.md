---
'@molecule/api-resource-device': minor
---

Skip the in-process per-user mutex when called inside an active database transaction (preventing lock-order deadlocks), align the default PostgreSQL advisory lock key to `molecule:user:<userId>` (configurable via `advisoryLockKey`), and forward per-call `CreateSessionOptions.context` to `beforeCreateSession`.
