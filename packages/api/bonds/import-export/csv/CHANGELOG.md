# @molecule/api-import-export-csv

## 1.0.6

### Patch Changes

- Promote behavioral guarantees, error handling, and integration handoff contracts into package documentation.

## 1.0.5

### Patch Changes

- Fix request validation, error handling, provider compatibility, and peer dependency ranges across API packages.

## 1.0.4

### Patch Changes

- An import is refused past 50 MiB (`maxImportBytes`) or 250,000 rows (`maxImportRows`) instead of being held in memory whole. Both limits can be changed when the provider is created.

## 1.0.1

### Patch Changes

- Ship the generated package documentation.

  1.0.0 published with `files: ["dist"]`, so no package carried a README and every
  npm page read "This package does not have a README". The generated doc (formerly
  MOLECULE.md, now README.md) is now included in the tarball, giving both humans and
  coding agents the full API reference from node_modules.

- Updated dependencies
  - @molecule/api-database@1.0.1
  - @molecule/api-import-export@1.0.1
