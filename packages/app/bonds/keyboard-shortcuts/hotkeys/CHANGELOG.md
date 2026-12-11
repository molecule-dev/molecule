# @molecule/app-keyboard-shortcuts-hotkeys

## 1.0.4

### Patch Changes

- Support stacked shortcut registrations with owner-isolated disposers and layout-independent `event.key` matching for single punctuation keys such as `?` and `#`.

## 1.0.1

### Patch Changes

- Ship the generated package documentation.

  1.0.0 published with `files: ["dist"]`, so no package carried a README and every
  npm page read "This package does not have a README". The generated doc (formerly
  MOLECULE.md, now README.md) is now included in the tarball, giving both humans and
  coding agents the full API reference from node_modules.

- Updated dependencies
  - @molecule/app-keyboard-shortcuts@1.0.1
