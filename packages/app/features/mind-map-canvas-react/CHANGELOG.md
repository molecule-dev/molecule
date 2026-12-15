# @molecule/app-mind-map-canvas-react

## 4.2.0

### Minor Changes

- Support composable `children`, `className`, and compound sub-components across all frameworks

## 4.1.0

### Minor Changes

- Support mind-map editing on React Native with touch and accessibility activation.

### Patch Changes

- Accepts the next major version of the framework binding.
- Updated dependencies
  - @molecule/app-canvas-logic@1.1.0

## 4.0.3

### Patch Changes

- Remove unused code; behaviour is unchanged.

## 4.0.2

### Patch Changes

- Require the `@molecule/app-ui` version that has the ClassMap members these components use.

## 4.0.1

### Patch Changes

- Every clickable surface is reachable and operable from the keyboard and named for screen readers, using native buttons and radios where they fit.

## 4.0.0

### Patch Changes

- Updated dependencies
  - @molecule/app-react@4.0.0
  - @molecule/app-feature-canvas-react@4.0.0

## 3.0.0

### Patch Changes

- Updated dependencies
  - @molecule/app-react@3.0.0
  - @molecule/app-feature-canvas-react@3.0.0

## 2.0.0

### Patch Changes

- @molecule/app-react@2.0.0
- @molecule/app-feature-canvas-react@2.0.0

## 1.0.4

### Patch Changes

- A node's color renders as the shared inset accent bar on the node body instead of a border-left.

## 1.0.3

### Patch Changes

- 04d3f3b: Every labelled button renders through `cm.button()`; none is hand-styled. Visual parity with the design system, no API change.

## 1.0.1

### Patch Changes

- Ship the generated package documentation.

  1.0.0 published with `files: ["dist"]`, so no package carried a README and every
  npm page read "This package does not have a README". The generated doc (formerly
  MOLECULE.md, now README.md) is now included in the tarball, giving both humans and
  coding agents the full API reference from node_modules.

- Updated dependencies
  - @molecule/app-feature-canvas-react@1.0.1
  - @molecule/app-react@1.0.1
  - @molecule/app-ui@1.0.1
