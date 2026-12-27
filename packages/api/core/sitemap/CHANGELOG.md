# @molecule/api-sitemap

## 1.1.0

### Minor Changes

- Add optional `lastBuildDate` to `RSSFeed` and emit `<lastBuildDate>` in XML RSS output only when explicitly provided so feed generation stays deterministic.

## 1.0.3

### Patch Changes

- a5728e8: The missing-provider error now names the exact call to fix it: `bond('sitemap', provider)`.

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
