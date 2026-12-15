# @molecule/app-oauth-buttons-react

## 4.5.0

### Minor Changes

- Support composable `children`, `className`, and compound sub-components across all frameworks

## 4.4.0

### Minor Changes

- Use up to 4 columns for icon-only OAuth button grids (including horizontal overflow past 4 providers), keep 2 columns when `showLabels` is enabled, and add an optional `columns` prop to override the column cap.

## 4.3.0

### Minor Changes

- Add Slack OAuth provider support, logo, brand styling, and translations.

## 4.2.1

### Patch Changes

- Accepts the next major version of the framework binding.

## 4.2.0

### Minor Changes

- Render with the renderer-neutral elements, so the component also renders on React Native; it peers on `@molecule/app-ui-react` 4.4.

## 4.1.0

### Minor Changes

- A provider without a built-in label now renders through one fallback translation key that passes the provider name as a placeholder, instead of a translation key built at runtime. The locale bond adds that key in every language.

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

## 1.0.2

### Patch Changes

- Transparent OAuth divider label — flanking hairlines instead of a background-color mask.

## 1.0.1

### Patch Changes

- Ship the generated package documentation.

  1.0.0 published with `files: ["dist"]`, so no package carried a README and every
  npm page read "This package does not have a README". The generated doc (formerly
  MOLECULE.md, now README.md) is now included in the tarball, giving both humans and
  coding agents the full API reference from node_modules.

- Updated dependencies
  - @molecule/app-oauth-logos-react@1.0.1
  - @molecule/app-react@1.0.1
  - @molecule/app-ui@1.0.1
