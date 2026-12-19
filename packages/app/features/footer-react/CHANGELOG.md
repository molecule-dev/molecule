# @molecule/app-footer-react

## 4.6.0

### Minor Changes

- Export standalone `LegalModal` with in-place same-site legal document link switching and scroll reset.

## 4.5.0

### Minor Changes

- Add `variant="inline"`, optional `aboutHref`, `legalMode: 'modal' | 'route' | 'none'` with external URL support, `showLanguage="auto"`, and `version` overrides to `AppFooter`.

## 4.4.0

### Minor Changes

- Support composable `children`, `className`, and compound sub-components across all frameworks

## 4.3.1

### Patch Changes

- Accepts the next major version of the framework binding.

## 4.3.0

### Minor Changes

- Uses the renderer-neutral UI kit for the footer’s legal and language dialogs. Requires `@molecule/app-ui-react` 4.7.0.

## 4.2.2

### Patch Changes

- Restores the original web markup order of internal and external footer links.

## 4.2.1

### Patch Changes

- Render footer legal translations through portable React elements.

## 4.2.0

### Minor Changes

- Read the router through `@molecule/app-react` instead of React Router, so these components work under any routing bond; a guard or layout without children renders the binding's `RoutedView`.

### Patch Changes

- Requires a framework binding version that refuses a routing bond too old to give it a router.

## 4.1.0

### Minor Changes

- Export `AppFooterLoadContent`, the type of the `loadContent` prop.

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

## 1.0.2

### Patch Changes

- 22c0931: The `appName` interpolated into legal HTML (content page, legal modals, footer modals) is now HTML-escaped before it reaches `dangerouslySetInnerHTML`, so a markup-carrying app name renders inert instead of executing inside the legal content.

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
