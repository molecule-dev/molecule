# @molecule/app-ai-image-generator-default

## 1.0.6

### Patch Changes

- Stream AI responses on Expo devices and generate chat message IDs across runtimes.

## 1.0.5

### Patch Changes

- Rejections that were discarded silently are now logged, or kept as commented no-ops where ignoring them is correct.

## 1.0.4

### Patch Changes

- The README lists every member of long type declarations and keeps long descriptions whole.

## 1.0.1

### Patch Changes

- Ship the generated package documentation.

  1.0.0 published with `files: ["dist"]`, so no package carried a README and every
  npm page read "This package does not have a README". The generated doc (formerly
  MOLECULE.md, now README.md) is now included in the tarball, giving both humans and
  coding agents the full API reference from node_modules.

- Updated dependencies
  - @molecule/app-ai-image-generator@1.0.1
  - @molecule/app-i18n@1.0.1
