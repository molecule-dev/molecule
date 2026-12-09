# @molecule/api-realtime-socketio

## 1.0.6

### Patch Changes

- Fix request validation, error handling, provider compatibility, and peer dependency ranges across API packages.

## 1.0.5

### Patch Changes

- Upgrade `engine.io` to `6.6.13` to address GHSA-v775-f652-7rv6.

## 1.0.3

### Patch Changes

- Updates engine.io to 6.6.11 (GHSA-2gc4-cqfq-p2gv).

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
