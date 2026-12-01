# @molecule/api-jwt-jsonwebtoken

## 1.0.6

### Patch Changes

- Harden request parsing, credential validation, rate limiting, OAuth identity checks, and email delivery with sanitized failure telemetry.

## 1.0.5

### Patch Changes

- Clarify that `JWT_PRIVATE_KEY` is required in production (fails fast when unset) and auto-generates only in development.

## 1.0.3

### Patch Changes

- 5b8ac62: The missing-key errors name the fix: call `sign()` / `verify()` from `@molecule/api-jwt`, which pass the configured keys.

## 1.0.1

### Patch Changes

- Ship the generated package documentation.

  1.0.0 published with `files: ["dist"]`, so no package carried a README and every
  npm page read "This package does not have a README". The generated doc (formerly
  MOLECULE.md, now README.md) is now included in the tarball, giving both humans and
  coding agents the full API reference from node_modules.

- Updated dependencies
  - @molecule/api-jwt@1.0.1
  - @molecule/api-secrets@1.0.1
