# @molecule/api-cron-bullmq

## 1.0.5

### Patch Changes

- Upgrade `bullmq` to 6.9.0 (with `ioredis` 5.11.1) to update transitive `cron-parser` past GHSA-r9w7-75q6-r884.

## 1.0.4

### Patch Changes

- Fix request validation, error handling, provider compatibility, and peer dependency ranges across API packages.

## 1.0.1

### Patch Changes

- Ship the generated package documentation.

  1.0.0 published with `files: ["dist"]`, so no package carried a README and every
  npm page read "This package does not have a README". The generated doc (formerly
  MOLECULE.md, now README.md) is now included in the tarball, giving both humans and
  coding agents the full API reference from node_modules.

- Updated dependencies
  - @molecule/api-bond@1.0.1
  - @molecule/api-cron@1.0.1
