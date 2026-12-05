# @molecule/api-resource-notification

## 1.0.10

### Patch Changes

- Decouple optional peer dependencies across API resources and app packages, add the database migrator bond slot, enforce SQLite pragmas on migration connections, improve CORS origin normalization, and update ConfirmButton accessible labels across armed and pending states.

## 1.0.9

### Patch Changes

- Harden API resource route ownership checks, rate limits, and SQLite/PostgreSQL schema integrity.

## 1.0.8

### Patch Changes

- Align generated API documentation with source declarations and signatures.

## 1.0.7

### Patch Changes

- Preserve authored TypeScript declarations in generated API documentation.

## 1.0.5

### Patch Changes

- 5ece940: The docs say that a table the app already creates keeps its own columns, so missing ones need an ALTER.

## 1.0.4

### Patch Changes

- 83cdaa5: The package now publishes its table SQL, so a project installing it from npm can create its tables.

## 1.0.3

### Patch Changes

- 7ad1d5b: The notification list endpoint clamps the `limit` query parameter to 1–500 and the `offset` to 0 or more.

## 1.0.1

### Patch Changes

- Ship the generated package documentation.

  1.0.0 published with `files: ["dist"]`, so no package carried a README and every
  npm page read "This package does not have a README". The generated doc (formerly
  MOLECULE.md, now README.md) is now included in the tarball, giving both humans and
  coding agents the full API reference from node_modules.

- Updated dependencies
  - @molecule/api-notification-center@1.0.1
