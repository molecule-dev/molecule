# @molecule/api-channel-slack

## 1.0.5

### Patch Changes

- Instantiate the default `provider` export lazily via a `Proxy` so env vars loaded after module import are picked up consistently.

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
  - @molecule/api-channel@1.0.1
  - @molecule/api-secrets@1.0.1
