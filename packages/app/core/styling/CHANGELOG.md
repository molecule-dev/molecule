# @molecule/app-styling

## 1.1.0

### Minor Changes

- The styling takes a mode marker: `setModeMarker` registers how an element is marked light or dark and `applyMode` applies it, so a styling bond owns that class and a theme bond names none.
  `MarkdownContent` takes its default class list from the class map's `prose`, so long-form text follows the app's theme in light and dark; with no class map bonded the container takes no class.

## 1.0.8

### Patch Changes

- Pass a typed Molecule theme to themeToCSS while keeping custom token values checked.

## 1.0.7

### Patch Changes

- Resolves numeric keys and defaults in class variance configurations.

## 1.0.6

### Patch Changes

- Align generated API documentation with source declarations and signatures.

## 1.0.5

### Patch Changes

- Preserve authored TypeScript declarations in generated API documentation.

## 1.0.3

### Patch Changes

- Document how `cn()` resolves conflicting classes by order.

## 1.0.1

### Patch Changes

- Ship the generated package documentation.

  1.0.0 published with `files: ["dist"]`, so no package carried a README and every
  npm page read "This package does not have a README". The generated doc (formerly
  MOLECULE.md, now README.md) is now included in the tarball, giving both humans and
  coding agents the full API reference from node_modules.
