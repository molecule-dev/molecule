# @molecule/api-resource-message

## 1.0.13

### Patch Changes

- Fix request validation, error handling, provider compatibility, and peer dependency ranges across API packages.

## 1.0.12

### Patch Changes

- Decouple optional peer dependencies across API resources and app packages, add the database migrator bond slot, enforce SQLite pragmas on migration connections, improve CORS origin normalization, and update ConfirmButton accessible labels across armed and pending states.

## 1.0.11

### Patch Changes

- Harden API resource route ownership checks, rate limits, and SQLite/PostgreSQL schema integrity.

## 1.0.10

### Patch Changes

- Keep the read handlers compatible with TypeScript projects that check unused parameters.

## 1.0.9

### Patch Changes

- Every error and label these packages show has one English text that matches its locale bond and is translated in every supported language; values are passed as {{placeholders}} instead of being written into the English.

## 1.0.8

### Patch Changes

- Declare the peers this package loads on start-up as required instead of optional.

## 1.0.6

### Patch Changes

- 5ece940: The docs say that a table the app already creates keeps its own columns, so missing ones need an ALTER.

## 1.0.5

### Patch Changes

- 83cdaa5: The package now publishes its table SQL, so a project installing it from npm can create its tables.

## 1.0.4

### Patch Changes

- dbd0dd1: The list endpoints clamp the `limit` query parameter into 1..500 — an oversized `limit` previously passed through unbounded to the store query (and the device query allowed up to 10000).

## 1.0.2

### Patch Changes

- e4d5855: The list endpoints now clamp the `limit` query parameter into 1..500 — an oversized `limit` previously passed through unbounded to the store query.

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
  - @molecule/api-locales-resource-message@1.0.1
  - @molecule/api-logger@1.0.1
  - @molecule/api-realtime@1.0.1
  - @molecule/api-resource@1.0.1
