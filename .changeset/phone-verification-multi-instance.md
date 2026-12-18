---
'@molecule/api-phone-verification': minor
'@molecule/api-phone-verification-sms': minor
---

Add multi-instance database transaction and sorted PostgreSQL advisory locks, multi-window rate-limit arrays with `limitScope`/`windowSeconds` error metadata, direct `getVerifiedRecord`/`persistVerifiedRecord` hooks, and explicit `devFallback` / 503 `not_configured` handling when no SMS provider is bonded.
