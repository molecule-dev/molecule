# @molecule/api-realtime-ws

## 1.0.6

### Patch Changes

- Upgrade `ws` to 8.23.4 to address GHSA-rx28-c24h-x234 and GHSA-w7p6-25gg-jppr.

## 1.0.5

### Patch Changes

- Fix request validation, error handling, provider compatibility, and peer dependency ranges across API packages.

## 1.0.4

### Patch Changes

- Update `ws` to `8.23.1` to address GHSA-37g9-w4hg-h9qr.

## 1.0.1

### Patch Changes

- Ship the generated package documentation.

  1.0.0 published with `files: ["dist"]`, so no package carried a README and every
  npm page read "This package does not have a README". The generated doc (formerly
  MOLECULE.md, now README.md) is now included in the tarball, giving both humans and
  coding agents the full API reference from node_modules.

- Updated dependencies
  - @molecule/api-bond@1.0.1
  - @molecule/api-realtime@1.0.1
