# @molecule/api-realtime-bus-postgresql

## 1.1.0

### Minor Changes

- Add per-scope bucket isolation and IPv6 /64 normalization to in-memory rate limiting, configurable per-user device caps and session hooks to the device service, excludeDeviceId/excludeClientId on realtime user disconnects, and TLS derivation, socket cleanup, onListening, and retryInitialConnect to the PostgreSQL realtime bus.

## 1.0.0

### Major Changes

- Initial release of the PostgreSQL `LISTEN`/`NOTIFY` `RealtimeBus` bond for `@molecule/api-realtime`.
