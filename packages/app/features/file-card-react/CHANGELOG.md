# @molecule/app-file-card-react

## 5.1.0

### Minor Changes

- Support composable `children`, `className`, and compound sub-components across all frameworks

## 5.0.1

### Patch Changes

- Accepts the next major version of the framework binding.

## 5.0.0

### Major Changes

- Render file cards with shared elements and deliver renderer-neutral mouse events to card handlers.

## 4.1.1

### Patch Changes

- A node prop that renders nothing, such as an empty list, `false` or `''`, renders the same as leaving the prop out.

## 4.1.0

### Minor Changes

- The file kind and size labels are translated (`file-card.kind.*`, `file-card.size.*`); adds `sizeParts()` with the `SizeParts` and `SizeUnit` types, which split a byte count into a number and a unit.

## 4.0.2

### Patch Changes

- Every clickable surface is reachable and operable from the keyboard and named for screen readers, using native buttons and radios where they fit.

## 4.0.1

### Patch Changes

- Every error and label these packages show has one English text that matches its locale bond and is translated in every supported language; values are passed as {{placeholders}} instead of being written into the English.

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
