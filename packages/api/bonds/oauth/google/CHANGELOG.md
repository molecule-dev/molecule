# @molecule/api-oauth-google

## 1.2.4

### Patch Changes

- Fix request validation, error handling, provider compatibility, and peer dependency ranges across API packages.

## 1.2.3

### Patch Changes

- Harden request parsing, credential validation, rate limiting, OAuth identity checks, and email delivery with sanitized failure telemetry.

## 1.2.2

### Patch Changes

- Align generated API documentation with source declarations and signatures.

## 1.2.0

### Minor Changes

- The provider profile image is captured as the user's avatar.

## 1.1.0

### Minor Changes

- Map the user's display name and profile image (`picture`) from the Google userinfo response.

## 1.0.1

### Patch Changes

- Ship the generated package documentation.

  1.0.0 published with `files: ["dist"]`, so no package carried a README and every
  npm page read "This package does not have a README". The generated doc (formerly
  MOLECULE.md, now README.md) is now included in the tarball, giving both humans and
  coding agents the full API reference from node_modules.

- Updated dependencies
  - @molecule/api-bond@1.0.1
  - @molecule/api-http@1.0.1
  - @molecule/api-oauth@1.0.1
  - @molecule/api-secrets@1.0.1
