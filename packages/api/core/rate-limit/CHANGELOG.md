# @molecule/api-rate-limit

## 1.2.0

### Minor Changes

- Add atomic multi-bucket `reserveBuckets()` helper and customizable `key`, `buckets`, `buildError`, and `failOpen` middleware options while keeping `RateLimitRequest` directly assignable from Express 5 `Request`.

## 1.1.1

### Patch Changes

- Return clean client errors for malformed JSON bodies and invalid UUID lookups, pass per-route rate-limit options without mutating global config, guard non-string crypto inputs, and warn once on unsupported Sprites file watching.

## 1.1.0

### Minor Changes

- Support optional per-call windowMs and max overrides in rate-limit consume() and use them in auth rate limiting without mutating global provider configuration.

## 1.0.5

### Patch Changes

- Harden request parsing, credential validation, rate limiting, OAuth identity checks, and email delivery with sanitized failure telemetry.
- Mount entitlement and rate-limit middleware directly on an Express router without casting the handler.

## 1.0.3

### Patch Changes

- a5728e8: The missing-provider error now names the exact call to fix it: `bond('rate-limit', provider)`.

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
