# @molecule/api-middleware-validation

## 1.2.0

### Minor Changes

- Validate framework-neutral resource requests as well as Express middleware requests.

## 1.1.3

### Patch Changes

- Decouple optional peer dependencies across API resources and app packages, add the database migrator bond slot, enforce SQLite pragmas on migration connections, improve CORS origin normalization, and update ConfirmButton accessible labels across armed and pending states.

## 1.1.2

### Patch Changes

- Preserve authored TypeScript declarations in generated API documentation.

## 1.1.0

### Minor Changes

- 20e8911: `validate()` and its wrappers take an optional `{ status, body }` for APIs whose validation failures use another status or error envelope.

## 1.0.3

### Patch Changes

- 240411e: Declares `@types/express` for the Express types it imports.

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
