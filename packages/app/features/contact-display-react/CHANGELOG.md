# @molecule/app-contact-display-react

## 4.2.0

### Minor Changes

- Support composable `children`, `className`, and compound sub-components across all frameworks

## 4.1.2

### Patch Changes

- Fix layout, alignment, hit-target, and click-handling regressions across interactive feature rows, headers, overlays, and autocomplete options without introducing nested interactive controls.

## 4.1.1

### Patch Changes

- Accepts the next major version of the framework binding.

## 4.1.0

### Minor Changes

- Renders contact details with shared elements, including email and phone links.

## 4.0.1

### Patch Changes

- With `onClick` set, a transparent native button covers the whole row, named by the contact name, so a click, Enter or Space activates the contact. The mail and phone links and the `actions` slot sit above that button and keep their own clicks; in the Angular port the handler now takes no click event.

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
