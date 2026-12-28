# @molecule/app-pagination-bar-react

## 4.3.1

### Patch Changes

- Update the PaginationBar Quick Start example to use URL-backed `useListRoute()` on routable list pages while noting local state is only for embedded non-route controls.

## 4.3.0

### Minor Changes

- Support composable `children`, `className`, and compound sub-components across all frameworks

## 4.2.1

### Patch Changes

- Accepts the next major version of the framework binding.

## 4.2.0

### Minor Changes

- 7a92839: Make the page-size picker available on React Native.

## 4.1.0

### Minor Changes

- Render with the renderer-neutral elements, so the component also renders on React Native; it peers on `@molecule/app-ui-react` 4.4.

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
