# @molecule/api-rate-limit-memory

## 1.2.0

### Minor Changes

- Add per-scope bucket isolation and IPv6 /64 normalization to in-memory rate limiting, configurable per-user device caps and session hooks to the device service, excludeDeviceId/excludeClientId on realtime user disconnects, and TLS derivation, socket cleanup, onListening, and retryInitialConnect to the PostgreSQL realtime bus.

## 1.1.3

### Patch Changes

- Harden rate-limit scope isolation (computing scopes from raw keys so a global `keyPrefix` preserves the full 10,000-bucket capacity for unscoped keys).

## 1.1.2

### Patch Changes

- Honor each bucket's own `windowMs` and `max` in `check()`, `getRemaining()`, `refund()`, and eviction so per-call long-window limits are preserved across their full window.

## 1.1.1

### Patch Changes

- Expire rate-limit entries during requests so Workers can import the provider without starting a global timer.

## 1.1.0

### Minor Changes

- Support optional per-call windowMs and max overrides in rate-limit consume() and use them in auth rate limiting without mutating global provider configuration.

## 1.0.4

### Patch Changes

- Harden request parsing, credential validation, rate limiting, OAuth identity checks, and email delivery with sanitized failure telemetry.

## 1.0.1

### Patch Changes

- Ship the generated package documentation.

  1.0.0 published with `files: ["dist"]`, so no package carried a README and every
  npm page read "This package does not have a README". The generated doc (formerly
  MOLECULE.md, now README.md) is now included in the tarball, giving both humans and
  coding agents the full API reference from node_modules.

- Updated dependencies
  - @molecule/api-rate-limit@1.0.1
