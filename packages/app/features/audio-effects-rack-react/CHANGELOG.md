# @molecule/app-feature-audio-effects-rack-react

## 4.2.0

### Minor Changes

- Support composable `children`, `className`, and compound sub-components across all frameworks

## 4.1.2

### Patch Changes

- Guard keyboard handlers against modified shortcuts and interactive descendants, clean up event listeners and timers across app packages, and preserve Angular icon DOM and sanitized SVG rendering.

## 4.1.1

### Patch Changes

- Accepts the next major version of the framework binding.

## 4.1.0

### Minor Changes

- Render the effects rack on web and React Native with shared panel reordering.

## 4.0.2

### Patch Changes

- Effect kind and parameter labels are now looked up by literal translation keys, with one fallback label for parameters outside the built-in effect schemas. The locale bond adds that fallback label in every language.

## 4.0.1

### Patch Changes

- Require the `@molecule/app-ui` version that has the ClassMap members these components use.

## 4.0.0

### Patch Changes

- Updated dependencies
  - @molecule/app-react@4.0.0

## 3.0.0

### Patch Changes

- Updated dependencies
  - @molecule/app-react@3.0.0

## 2.0.0

### Patch Changes

- @molecule/app-react@2.0.0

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
  - @molecule/app-react@1.0.1
  - @molecule/app-ui@1.0.1
