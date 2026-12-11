# @molecule/api-resource-wiki-page

## 1.1.2

### Patch Changes

- Harden API resource schema, query, date, and numeric bounds validation across 17 resource packages, wrap event-type availability rule replacement in a transaction, and register optional Mailgun and Stripe Connect webhook signing secrets.

## 1.1.1

### Patch Changes

- Fix request validation, error handling, provider compatibility, and peer dependency ranges across API packages.

## 1.1.0

### Minor Changes

- Support Fetch-native resource mounting and asynchronous session signing while preserving the Express entry points. Add Hono middleware and Web Crypto bonds for native API hosts.

## 1.0.11

### Patch Changes

- Decouple optional peer dependencies across API resources and app packages, add the database migrator bond slot, enforce SQLite pragmas on migration connections, improve CORS origin normalization, and update ConfirmButton accessible labels across armed and pending states.

## 1.0.10

### Patch Changes

- Remove redundant keys and indexes from resource setup SQL and index articles by author and descending update time.

## 1.0.9

### Patch Changes

- Types validation middleware against the wiki page route schemas.

## 1.0.8

### Patch Changes

- Read the session and route parameters through `@molecule/api-resource`, so installing this resource no longer installs the Express bond bundle.

## 1.0.7

### Patch Changes

- Preserve authored TypeScript declarations in generated API documentation.

## 1.0.5

### Patch Changes

- 5ece940: The docs say that a table the app already creates keeps its own columns, so missing ones need an ALTER.

## 1.0.4

### Patch Changes

- f6510fe: `slugify` folds accents.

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
  - @molecule/api-bonds-default-express@1.0.1
  - @molecule/api-database@1.0.1
  - @molecule/api-i18n@1.0.1
  - @molecule/api-middleware-validation@1.0.1
  - @molecule/api-search@1.0.1
