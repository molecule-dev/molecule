# @molecule/api-resource-room-type

## 1.0.9

### Patch Changes

- Harden API resource schema, query, date, and numeric bounds validation across 17 resource packages, wrap event-type availability rule replacement in a transaction, and register optional Mailgun and Stripe Connect webhook signing secrets.

## 1.0.8

### Patch Changes

- Harden API resource route ownership checks, rate limits, and SQLite/PostgreSQL schema integrity.

## 1.0.7

### Patch Changes

- Ignores repeated query values when applying room property and availability filters.

## 1.0.6

### Patch Changes

- Declare the peers this package loads on start-up as required instead of optional.

## 1.0.4

### Patch Changes

- 5ece940: The docs say that a table the app already creates keeps its own columns, so missing ones need an ALTER.

## 1.0.3

### Patch Changes

- 83cdaa5: The package now publishes its table SQL, so a project installing it from npm can create its tables.

## 1.0.1

### Patch Changes

- Ship the generated package documentation.

  1.0.0 published with `files: ["dist"]`, so no package carried a README and every
  npm page read "This package does not have a README". The generated doc (formerly
  MOLECULE.md, now README.md) is now included in the tarball, giving both humans and
  coding agents the full API reference from node_modules.

- Updated dependencies
  - @molecule/api-database@1.0.1
  - @molecule/api-i18n@1.0.1
  - @molecule/api-logger@1.0.1
  - @molecule/api-permissions@1.0.1
  - @molecule/api-resource@1.0.1
  - @molecule/api-resource-property@1.0.1
