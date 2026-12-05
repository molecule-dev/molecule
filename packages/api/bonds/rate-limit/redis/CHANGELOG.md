# @molecule/api-rate-limit-redis

## 1.1.0

### Minor Changes

- Support optional per-call windowMs and max overrides in rate-limit consume() and use them in auth rate limiting without mutating global provider configuration.

## 1.0.5

### Patch Changes

- Harden request parsing, credential validation, rate limiting, OAuth identity checks, and email delivery with sanitized failure telemetry.

## 1.0.4

### Patch Changes

- Align generated API documentation with source declarations and signatures.

## 1.0.1

### Patch Changes

- Ship the generated package documentation.

  1.0.0 published with `files: ["dist"]`, so no package carried a README and every
  npm page read "This package does not have a README". The generated doc (formerly
  MOLECULE.md, now README.md) is now included in the tarball, giving both humans and
  coding agents the full API reference from node_modules.

- Updated dependencies
  - @molecule/api-bond@1.0.1
  - @molecule/api-rate-limit@1.0.1
