# @molecule/app-legal-pages-react

## 4.3.0

### Minor Changes

- Support composable `children`, `className`, and compound sub-components across all frameworks

## 4.2.1

### Patch Changes

- Accepts the next major version of the framework binding.

## 4.2.0

### Minor Changes

- Uses the renderer-neutral UI kit for legal content and dialogs. Requires `@molecule/app-ui-react` 4.7.0.

## 4.1.2

### Patch Changes

- Render legal pages and modals through portable React elements.

## 4.1.1

### Patch Changes

- A node prop that renders nothing, such as an empty list, `false` or `''`, renders the same as leaving the prop out.

## 4.1.0

### Minor Changes

- Read the router through `@molecule/app-react` instead of React Router, so these components work under any routing bond; a guard or layout without children renders the binding's `RoutedView`.

### Patch Changes

- Requires a framework binding version that refuses a routing bond too old to give it a router.

## 4.0.2

### Patch Changes

- Require the `@molecule/app-ui` version that has the ClassMap members these components use.

## 4.0.1

### Patch Changes

- Feature components style through ClassMap tokens instead of raw class names, so a styling bond swap restyles them too; the Tailwind bond renders the same classes as before.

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

## 1.1.3

### Patch Changes

- e15c19a: Fleet audit fixes: stop emitting secondary `<header>` elements from shared shells — the auth brand header and legal ContentPageShell hero now render `<div>`/`<section>` (apps with their own top bar rendered two banners), the billing PricingPage heading/tier cards no longer use `<header>`, and AuthShellCardColumn gains `min-w-0` so wide auth forms no longer push pages past the mobile viewport.

## 1.1.1

### Patch Changes

- 22c0931: The `appName` interpolated into legal HTML (content page, legal modals, footer modals) is now HTML-escaped before it reaches `dangerouslySetInnerHTML`, so a markup-carrying app name renders inert instead of executing inside the legal content.

## 1.1.0

### Minor Changes

- 49f6145: `PlanUpdatedPage` now confirms the purchase a checkout redirect returns with, showing a spinner while it is in flight and a retry if it fails. New `provider` and `verify` props. Requires `@molecule/app-react` ^1.1.0.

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
