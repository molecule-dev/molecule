# @molecule/app-file-upload

## 1.2.0

### Minor Changes

- Add `createLazyStore`, `getRelativeTimeParts` and `<RelativeTime now>`, keyboard shortcut filter/overlay/control guards, custom upload transports with structured error and late-success handling, virtual scroll `scrollMargin`/`initialRect`/test provider support, configurable PWA registration, flexible Vite PWA/plugin options including `precacheAppChunks`, and browser `Notification` feature detection.

## 1.1.0

### Minor Changes

- Accepts portable file selections in the upload queue alongside browser files.

## 1.0.1

### Patch Changes

- Ship the generated package documentation.

  1.0.0 published with `files: ["dist"]`, so no package carried a README and every
  npm page read "This package does not have a README". The generated doc (formerly
  MOLECULE.md, now README.md) is now included in the tarball, giving both humans and
  coding agents the full API reference from node_modules.

- Updated dependencies
  - @molecule/app-bond@1.0.1
