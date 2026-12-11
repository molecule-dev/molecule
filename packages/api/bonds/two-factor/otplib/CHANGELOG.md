# @molecule/api-two-factor-otplib

## 1.0.6

### Patch Changes

- Return clean client errors for malformed JSON bodies and invalid UUID lookups, pass per-route rate-limit options without mutating global config, guard non-string crypto inputs, and warn once on unsupported Sprites file watching.

## 1.0.5

### Patch Changes

- Allow verifying legacy 80-bit (16-char base32) TOTP secrets while keeping newly generated secrets at 160 bits and reporting genuinely truncated secrets accurately.

## 1.0.3

### Patch Changes

- Documentation: the README now ships runnable example code, with the proven-correct TOTP snippet for otplib v13.

## 1.0.1

### Patch Changes

- Ship the generated package documentation.

  1.0.0 published with `files: ["dist"]`, so no package carried a README and every
  npm page read "This package does not have a README". The generated doc (formerly
  MOLECULE.md, now README.md) is now included in the tarball, giving both humans and
  coding agents the full API reference from node_modules.

- Updated dependencies
  - @molecule/api-two-factor@1.0.1
