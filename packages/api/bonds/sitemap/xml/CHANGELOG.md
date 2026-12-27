# @molecule/api-sitemap-xml

## 1.1.1

### Patch Changes

- Reject invalid dates and timezone-less datetime strings in `toRFC822` instead of emitting `"Invalid Date"` or host-local timestamps.

## 1.1.0

### Minor Changes

- Add optional `lastBuildDate` to `RSSFeed` and emit `<lastBuildDate>` in XML RSS output only when explicitly provided so feed generation stays deterministic.

## 1.0.1

### Patch Changes

- Ship the generated package documentation.

  1.0.0 published with `files: ["dist"]`, so no package carried a README and every
  npm page read "This package does not have a README". The generated doc (formerly
  MOLECULE.md, now README.md) is now included in the tarball, giving both humans and
  coding agents the full API reference from node_modules.

- Updated dependencies
  - @molecule/api-sitemap@1.0.1
