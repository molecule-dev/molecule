# @molecule/app-filesystem

## 1.1.2

### Patch Changes

- Guard non-finite numbers and invalid dates in core and native formatting utilities

## 1.1.1

### Patch Changes

- Allow React Native projects to import portable file types without loading the browser DOM type library.

## 1.1.0

### Minor Changes

- Adds portable file selections, shared type and size filtering, and a browser adapter for reading and uploading selected files.

## 1.0.5

### Patch Changes

- Every error and label these packages show has one English text that matches its locale bond and is translated in every supported language; values are passed as {{placeholders}} instead of being written into the English.

## 1.0.4

### Patch Changes

- Align generated API documentation with source declarations and signatures.

## 1.0.1

### Patch Changes

- Ship the generated package documentation.

  1.0.0 published with `files: ["dist"]`, so no package carried a README and every
  npm page read "This package does not have a README". The generated doc (formerly
  MOLECULE.md, now README.md) is now included in the tarball, giving both humans and
  coding agents the full API reference from node_modules.

- Updated dependencies
  - @molecule/app-bond@1.0.1
  - @molecule/app-i18n@1.0.1
