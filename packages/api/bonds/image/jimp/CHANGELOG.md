# @molecule/api-image-jimp

## 1.0.5

### Patch Changes

- Upgrade `jimp` to 2.3.1 so transitive `zod` resolves to 4.6.7+ (resolving GHSA-mrhx-c7xc-m3w5).

## 1.0.4

### Patch Changes

- Preserve the image's aspect ratio when resizing by width or height alone.

## 1.0.1

### Patch Changes

- Ship the generated package documentation.

  1.0.0 published with `files: ["dist"]`, so no package carried a README and every
  npm page read "This package does not have a README". The generated doc (formerly
  MOLECULE.md, now README.md) is now included in the tarball, giving both humans and
  coding agents the full API reference from node_modules.

- Updated dependencies
  - @molecule/api-image@1.0.1
