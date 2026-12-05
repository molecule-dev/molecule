# @molecule/app-platform

## 1.1.1

### Patch Changes

- Decouple optional peer dependencies across API resources and app packages, add the database migrator bond slot, enforce SQLite pragmas on migration connections, improve CORS origin normalization, and update ConfirmButton accessible labels across armed and pending states.

## 1.1.0

### Minor Changes

- Capacitor startup registers the app’s selected push provider and leaves push optional for other apps.

## 1.0.6

### Patch Changes

- Checks optional Capacitor and Electron runtime properties before using them.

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
  - @molecule/app-lifecycle@1.0.1
  - @molecule/app-logger@1.0.1
  - @molecule/app-push@1.0.1
