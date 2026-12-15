# @molecule/app-video-player-react

## 4.2.0

### Minor Changes

- Support composable `children`, `className`, and compound sub-components across all frameworks

## 4.1.1

### Patch Changes

- Guard media time and financial delta/date/amount formatters against negative, invalid, and non-finite inputs across all framework bindings.

## 4.1.0

### Minor Changes

- Play video on React Native with the same controls and language-tagged captions as React DOM.

### Patch Changes

- Accepts the next major version of the framework binding.

## 4.0.2

### Patch Changes

- Accessible names for seek, mute, fullscreen and captions are translated with English defaults, and a new `captionsLabel` prop names the captions track. Player chrome uses the theme's scrim and on-tone colours instead of fixed black and white.

## 4.0.1

### Patch Changes

- Require the `@molecule/app-ui` version that has the ClassMap members these components use.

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
