# @molecule/api-i18n-simple

## 1.0.4

### Patch Changes

- Guard invalid dates, non-finite numbers, and unset locales across i18n formatters

## 1.0.3

### Patch Changes

- An explicit empty `defaultValue` is returned for a missing key instead of the key itself, as in i18next.

## 1.0.1

### Patch Changes

- Ship the generated package documentation.

  1.0.0 published with `files: ["dist"]`, so no package carried a README and every
  npm page read "This package does not have a README". The generated doc (formerly
  MOLECULE.md, now README.md) is now included in the tarball, giving both humans and
  coding agents the full API reference from node_modules.

- Updated dependencies
  - @molecule/api-i18n@1.0.1
