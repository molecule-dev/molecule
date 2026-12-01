# @molecule/api-cache

## 1.1.3

### Patch Changes

- Show how to cache and invalidate user profiles with the in-memory provider.

## 1.1.2

### Patch Changes

- Preserve authored TypeScript declarations in generated API documentation.

## 1.1.0

### Minor Changes

- 7b65737: Adds an optional ping() so a readiness probe can tell a cache outage from a cache miss.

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
