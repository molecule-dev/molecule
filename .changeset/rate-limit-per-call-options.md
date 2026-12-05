---
'@molecule/api-rate-limit': minor
'@molecule/api-rate-limit-memory': minor
'@molecule/api-rate-limit-redis': minor
'@molecule/api-resource-user': patch
---

Support optional per-call windowMs and max overrides in rate-limit consume() and use them in auth rate limiting without mutating global provider configuration.
