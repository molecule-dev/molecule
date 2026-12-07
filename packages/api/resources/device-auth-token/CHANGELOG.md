# @molecule/api-resource-device-auth-token

## 1.0.5

### Patch Changes

- The constant-time compare is documented accurately: its time does not depend on where two values differ, but it does depend on how long the longer value is.

## 1.0.4

### Patch Changes

- Remove redundant keys and indexes from resource setup SQL and index articles by author and descending update time.

## 1.0.1

### Patch Changes

- Ship the generated package documentation.

  1.0.0 published with `files: ["dist"]`, so no package carried a README and every
  npm page read "This package does not have a README". The generated doc (formerly
  MOLECULE.md, now README.md) is now included in the tarball, giving both humans and
  coding agents the full API reference from node_modules.

- Updated dependencies
  - @molecule/api-database@1.0.1
  - @molecule/api-resource@1.0.1
