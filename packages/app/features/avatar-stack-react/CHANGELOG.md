# @molecule/app-avatar-stack-react

## 5.1.0

### Minor Changes

- Support composable `children`, `className`, and compound sub-components across all frameworks

## 5.0.1

### Patch Changes

- Accepts the next major version of the framework binding.

## 5.0.0

### Major Changes

- Use Box and Anchor props for UserChip and render avatar stacks on web and React Native.

## 4.1.2

### Patch Changes

- A node prop that renders nothing, such as an empty list, `false` or `''`, renders the same as leaving the prop out.

## 4.1.1

### Patch Changes

- UserChip without `href` renders the same DOM as before; only a linked chip wraps its avatar as decorative.

## 4.1.0

### Minor Changes

- Render linked user identities with one canonical name link and separate avatar and action content.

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
