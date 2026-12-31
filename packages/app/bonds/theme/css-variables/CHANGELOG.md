# @molecule/app-theme-css-variables

## 1.1.0

### Minor Changes

- Make `@molecule/app-theme-css-variables` lazy and CSP-safe, allow navigation-only paths in `prefer-generated-resource-clients`, capture structured Playwright check observations in `@molecule/api-ai-tools`, align `@molecule/api-static-site/annotated` provider types and document-level provenance deduplication, return structured measurements from `@molecule/app-margin-notes-html/testing`, and sync subpath and resource operation-map docs.

## 1.0.9

### Patch Changes

- Follow live `prefers-color-scheme` changes when `systemDefault` is enabled until the user selects a theme explicitly.

## 1.0.8

### Patch Changes

- The styling takes a mode marker: `setModeMarker` registers how an element is marked light or dark and `applyMode` applies it, so a styling bond owns that class and a theme bond names none.
  `MarkdownContent` takes its default class list from the class map's `prose`, so long-form text follows the app's theme in light and dark; with no class map bonded the container takes no class.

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
