# @molecule/api-ai-vector-store-pgvector

## 1.0.5

### Patch Changes

- Fix request validation, error handling, provider compatibility, and peer dependency ranges across API packages.

## 1.0.4

### Patch Changes

- A filter whose operator is not known is refused. It used to add no condition, which widened the search or the report to rows the filter was meant to keep out.

## 1.0.1

### Patch Changes

- Ship the generated package documentation.

  1.0.0 published with `files: ["dist"]`, so no package carried a README and every
  npm page read "This package does not have a README". The generated doc (formerly
  MOLECULE.md, now README.md) is now included in the tarball, giving both humans and
  coding agents the full API reference from node_modules.

- Updated dependencies
  - @molecule/api-ai-vector-store@1.0.1
