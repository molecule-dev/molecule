# @molecule/api-channel-whatsapp

## 1.0.6

### Patch Changes

- Validate Discord Ed25519 signature/key hex strictly and normalize whitespace and hex casing in WhatsApp `X-Hub-Signature-256` verification.

## 1.0.5

### Patch Changes

- Fix request validation, error handling, provider compatibility, and peer dependency ranges across API packages.

## 1.0.4

### Patch Changes

- The README lists every member of long type declarations and keeps long descriptions whole.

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
