# @molecule/api-templating-mjml

## 1.0.6

### Patch Changes

- Fix request validation, error handling, provider compatibility, and peer dependency ranges across API packages.

## 1.0.5

### Patch Changes

- Uses the Handlebars types for helpers and partials copied into render-local environments.

## 1.0.3

### Patch Changes

- 65c673c: Updates handlebars to 4.7.10, which fixes three template-injection advisories.

## 1.0.1

### Patch Changes

- Ship the generated package documentation.

  1.0.0 published with `files: ["dist"]`, so no package carried a README and every
  npm page read "This package does not have a README". The generated doc (formerly
  MOLECULE.md, now README.md) is now included in the tarball, giving both humans and
  coding agents the full API reference from node_modules.

- Updated dependencies
  - @molecule/api-templating@1.0.1
