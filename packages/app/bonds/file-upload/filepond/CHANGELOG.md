# @molecule/app-file-upload-filepond

## 1.2.0

### Minor Changes

- Add `createLazyStore`, `getRelativeTimeParts` and `<RelativeTime now>`, keyboard shortcut filter/overlay/control guards, custom upload transports with structured error and late-success handling, virtual scroll `scrollMargin`/`initialRect`/test provider support, configurable PWA registration, flexible Vite PWA/plugin options including `precacheAppChunks`, and browser `Notification` feature detection.

## 1.1.1

### Patch Changes

- Preserve the original image preview when the runtime cannot resize it.

## 1.1.0

### Minor Changes

- Uploads portable file selections with their original filename and bytes, including when retried.

## 1.0.4

### Patch Changes

- Documents the companion locale bond that translates its text.

## 1.0.1

### Patch Changes

- Ship the generated package documentation.

  1.0.0 published with `files: ["dist"]`, so no package carried a README and every
  npm page read "This package does not have a README". The generated doc (formerly
  MOLECULE.md, now README.md) is now included in the tarball, giving both humans and
  coding agents the full API reference from node_modules.

- Updated dependencies
  - @molecule/app-file-upload@1.0.1
  - @molecule/app-i18n@1.0.1
