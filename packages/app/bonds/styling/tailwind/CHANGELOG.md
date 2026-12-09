# @molecule/app-styling-tailwind

## 1.1.1

### Patch Changes

- The styling takes a mode marker: `setModeMarker` registers how an element is marked light or dark and `applyMode` applies it, so a styling bond owns that class and a theme bond names none.
  `MarkdownContent` takes its default class list from the class map's `prose`, so long-form text follows the app's theme in light and dark; with no class map bonded the container takes no class.

## 1.1.0

### Minor Changes

- Map the theme's overlay colour, so `bg-overlay` follows the theme.

## 1.0.5

### Patch Changes

- Align generated API documentation with source declarations and signatures.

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

- Updated dependencies
  - @molecule/app-styling@1.0.1
  - @molecule/app-theme@1.0.1
