# @molecule/app-theme-css-variables

## 1.0.7

### Patch Changes

- Keep theme selection available when a browser blocks access to its storage.

## 1.0.6

### Patch Changes

- Requires `@molecule/app-theme` 1.0.2 (`getServerTheme`) or later, the first release that declares what it uses.

## 1.0.5

### Patch Changes

- Name `@molecule/app-theme-nativewind` as the theme provider for React Native apps.

## 1.0.2

### Patch Changes

- 73962e5: `systemDefault` option: with no persisted choice, start on the theme whose mode matches the OS preference; `getServerTheme()` reports `defaultTheme` for server and build-time renders.

## 1.0.1

### Patch Changes

- Ship the generated package documentation.

  1.0.0 published with `files: ["dist"]`, so no package carried a README and every
  npm page read "This package does not have a README". The generated doc (formerly
  MOLECULE.md, now README.md) is now included in the tarball, giving both humans and
  coding agents the full API reference from node_modules.

- Updated dependencies
  - @molecule/app-theme@1.0.1
