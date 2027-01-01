# @molecule/api-realtime

## 1.2.1

### Patch Changes

- Promote behavioral guarantees, error handling, and integration handoff contracts into package documentation.

## 1.2.0

### Minor Changes

- Add per-scope bucket isolation and IPv6 /64 normalization to in-memory rate limiting, configurable per-user device caps and session hooks to the device service, excludeDeviceId/excludeClientId on realtime user disconnects, and TLS derivation, socket cleanup, onListening, and retryInitialConnect to the PostgreSQL realtime bus.

## 1.1.0

### Minor Changes

- Add HTML sanitization and `unknown`-safe `isUuid`, field-level device validation errors, opt-in console activity payload/JSONL output, Mailgun signing/multipart/event webhook helpers, atomic entitlement reserve/release and cross-instance cache invalidation, flexible upload field matchers with memory storage and pre-storage authorization, SSE event IDs/resume/user disconnect/Express middleware/cross-instance bus support, and `@molecule/api-testing/http`.

## 1.0.3

### Patch Changes

- a5728e8: The missing-provider error now names the exact call to fix it: `bond('realtime', provider)`.

## 1.0.1

### Patch Changes

- Ship the generated package documentation.

  1.0.0 published with `files: ["dist"]`, so no package carried a README and every
  npm page read "This package does not have a README". The generated doc (formerly
  MOLECULE.md, now README.md) is now included in the tarball, giving both humans and
  coding agents the full API reference from node_modules.

- Updated dependencies
  - @molecule/api-bond@1.0.1
  - @molecule/api-i18n@1.0.1
