# @molecule/app-video-hls

## 1.0.4

### Patch Changes

- Support video core 2 and report the playable fallback source when the browser cannot play HLS.

## 1.0.1

### Patch Changes

- Ship the generated package documentation.

  1.0.0 published with `files: ["dist"]`, so no package carried a README and every
  npm page read "This package does not have a README". The generated doc (formerly
  MOLECULE.md, now README.md) is now included in the tarball, giving both humans and
  coding agents the full API reference from node_modules.

- Updated dependencies
  - @molecule/app-video@1.0.1
