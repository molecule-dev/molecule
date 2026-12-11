# @molecule/api-feed-rss-parser

## 1.0.6

### Patch Changes

- Replace raw SOH control byte in `utilities.ts` with an explicit `\x01` escape so the source file remains valid UTF-8 text.

## 1.0.5

### Patch Changes

- Update `fast-xml-parser` to `5.12.1` to address GHSA-7cfw-w2rf-f3jc.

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
