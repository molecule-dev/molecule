# @molecule/api-esign-hellosign

## 1.0.7

### Patch Changes

- Guard non-string credentials and bcrypt password-length errors in user auth handlers without orphaning rows, and guard out-of-range timestamps before calling `toISOString()` across payment, e-signature, wearable, and crypto price bonds.
- Throw tagged `config.notConfigured` errors when secrets are missing, preserve error tags through HelloSign error sanitization, and harden Stripe Identity signature parsing for whitespace, strict timestamps, uppercase hex, and raw Buffers.

## 1.0.6

### Patch Changes

- Rejections that were discarded silently are now logged, or kept as commented no-ops where ignoring them is correct.

## 1.0.5

### Patch Changes

- Align generated API documentation with source declarations and signatures.

## 1.0.4

### Patch Changes

- Preserve authored TypeScript declarations in generated API documentation.

## 1.0.1

### Patch Changes

- Ship the generated package documentation.

  1.0.0 published with `files: ["dist"]`, so no package carried a README and every
  npm page read "This package does not have a README". The generated doc (formerly
  MOLECULE.md, now README.md) is now included in the tarball, giving both humans and
  coding agents the full API reference from node_modules.

- Updated dependencies
  - @molecule/api-bond@1.0.1
  - @molecule/api-esign@1.0.1
  - @molecule/api-secrets@1.0.1
