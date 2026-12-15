# @molecule/app-collapsible-section-react

## 4.3.0

### Minor Changes

- Support composable `children`, `className`, and compound sub-components across all frameworks

## 4.2.0

### Minor Changes

- Add optional layout, rendering, and keyboard-navigation customization props across UI feature packages in React, Angular, Solid, Svelte, and Vue while preserving default rendering.

## 4.1.2

### Patch Changes

- Fix layout, alignment, hit-target, and click-handling regressions across interactive feature rows, headers, overlays, and autocomplete options without introducing nested interactive controls.

## 4.1.1

### Patch Changes

- Accepts the next major version of the framework binding.

## 4.1.0

### Minor Changes

- Render with the renderer-neutral elements, so the component also renders on React Native; it peers on `@molecule/app-ui-react` 4.4.

## 4.0.2

### Patch Changes

- A node prop that renders nothing, such as an empty list, `false` or `''`, renders the same as leaving the prop out.

## 4.0.1

### Patch Changes

- The toggle button now wraps only the label, with `actions` beside it in the same header row. Anything passed to `actions` may therefore contain buttons and links, and a click there does not toggle the section.

## 4.0.0

### Patch Changes

- Updated dependencies
  - @molecule/app-react@4.0.0
  - @molecule/app-ui-react@4.0.0

## 3.0.0

### Patch Changes

- Updated dependencies
  - @molecule/app-react@3.0.0
  - @molecule/app-ui-react@3.0.0

## 2.0.0

### Patch Changes

- @molecule/app-react@2.0.0
- @molecule/app-ui-react@2.0.0

## 1.0.1

### Patch Changes

- Ship the generated package documentation.

  1.0.0 published with `files: ["dist"]`, so no package carried a README and every
  npm page read "This package does not have a README". The generated doc (formerly
  MOLECULE.md, now README.md) is now included in the tarball, giving both humans and
  coding agents the full API reference from node_modules.

- Updated dependencies
  - @molecule/app-react@1.0.1
  - @molecule/app-ui@1.0.1
  - @molecule/app-ui-react@1.0.1
