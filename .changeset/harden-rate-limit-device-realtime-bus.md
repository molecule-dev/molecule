---
'@molecule/api-rate-limit-memory': minor
'@molecule/api-resource-device': minor
'@molecule/api-realtime': minor
'@molecule/api-realtime-bus-postgresql': minor
---

Add per-scope bucket isolation and IPv6 /64 normalization to in-memory rate limiting, configurable per-user device caps and session hooks to the device service, excludeDeviceId/excludeClientId on realtime user disconnects, and TLS derivation, socket cleanup, onListening, and retryInitialConnect to the PostgreSQL realtime bus.
