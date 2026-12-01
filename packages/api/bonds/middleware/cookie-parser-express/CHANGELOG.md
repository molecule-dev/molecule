# @molecule/api-middleware-cookie-parser-express

## 1.0.5

### Patch Changes

- Harden request parsing, credential validation, rate limiting, OAuth identity checks, and email delivery with sanitized failure telemetry.

## 1.0.4

### Patch Changes

- Types the default and configurable Express cookie parser adapters.

## 1.0.1

### Patch Changes

- Ship the generated package documentation.

  1.0.0 published with `files: ["dist"]`, so no package carried a README and every
  npm page read "This package does not have a README". The generated doc (formerly
  MOLECULE.md, now README.md) is now included in the tarball, giving both humans and
  coding agents the full API reference from node_modules.

- Updated dependencies
  - @molecule/api-middleware-cookie-parser@1.0.1
