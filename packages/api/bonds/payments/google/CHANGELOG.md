# @molecule/api-payments-google

## 2.0.2

### Patch Changes

- Fix request validation, error handling, provider compatibility, and peer dependency ranges across API packages.

## 2.0.1

### Patch Changes

- Validates decoded Google Play notification fields before verifying a purchase.

## 2.0.0

### Major Changes

- Updates `@googleapis/androidpublisher` to 42.3.1: the re-exported `androidpublisher_v3` types drop the deprecated subscription-level `latestOrderId`, and order ids now come from the line item's `latestSuccessfulOrderId`.

## 1.0.7

### Patch Changes

- Align generated API documentation with source declarations and signatures.

## 1.0.6

### Patch Changes

- Declare the peers this package loads on start-up as required instead of optional.

## 1.0.5

### Patch Changes

- Preserve authored TypeScript declarations in generated API documentation.

## 1.0.3

### Patch Changes

- Documentation: the README now ships runnable example code (and the server-only browser guard/formatting was regenerated).

## 1.0.1

### Patch Changes

- Ship the generated package documentation.

  1.0.0 published with `files: ["dist"]`, so no package carried a README and every
  npm page read "This package does not have a README". The generated doc (formerly
  MOLECULE.md, now README.md) is now included in the tarball, giving both humans and
  coding agents the full API reference from node_modules.

- Updated dependencies
  - @molecule/api-bond@1.0.1
  - @molecule/api-i18n@1.0.1
  - @molecule/api-payments@1.0.1
  - @molecule/api-secrets@1.0.1
