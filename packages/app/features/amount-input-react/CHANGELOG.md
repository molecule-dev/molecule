# @molecule/app-amount-input-react

## 4.1.0

### Minor Changes

- Support composable `children`, `className`, and compound sub-components across all frameworks

## 4.0.6

### Patch Changes

- Guard non-finite numbers and invalid dates across countdown, currency, amount-input, mini-calendar, and settings-actions-bar components

## 4.0.5

### Patch Changes

- Accepts the next major version of the framework binding.

## 4.0.4

### Patch Changes

- Render with the renderer-neutral elements, so the component also renders on React Native.

## 4.0.3

### Patch Changes

- Resolve the type toggle labels through literal `amountInput.type.<type>` translation keys, so the locale bond's translation applies in every language.

## 4.0.2

### Patch Changes

- Components read translations through `useTranslation()`, so their text changes language the moment the locale switches instead of on their next unrelated re-render.

## 4.0.1

### Patch Changes

- Documents the companion locale bond that translates its text.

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

## 1.0.3

### Patch Changes

- 240411e: Declares `@molecule/app-i18n` as a peer dependency.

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
