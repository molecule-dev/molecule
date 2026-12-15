# @molecule/app-auth-brand-header-react

## 4.3.0

### Minor Changes

- Support composable `children`, `className`, and compound sub-components across all frameworks

## 4.2.0

### Minor Changes

- Hide signed-out user-menu and settings controls, skip auth-modal interception when signed in or on auth routes, handle two-factor login challenges in-modal, add `as`/`wordmarkAs` heading controls and blank-tagline omission to `AuthBrandHeader`, add `inputMode` to `InputElementProps`, and avoid narrow-viewport overflow in `authFormWrapper`.

## 4.1.2

### Patch Changes

- Accepts the next major version of the framework binding.

## 4.1.1

### Patch Changes

- Keeps the original attribute order of the filled brand icon.

## 4.1.0

### Minor Changes

- Render with the renderer-neutral elements, so the component also renders on React Native; it peers on `@molecule/app-ui-react` 4.4.

## 4.0.3

### Patch Changes

- A node prop that renders nothing, such as an empty list, `false` or `''`, renders the same as leaving the prop out.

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

## 3.0.0

### Patch Changes

- Updated dependencies
  - @molecule/app-react@3.0.0

## 2.0.0

### Patch Changes

- @molecule/app-react@2.0.0

## 1.0.3

### Patch Changes

- e15c19a: Fleet audit fixes: stop emitting secondary `<header>` elements from shared shells — the auth brand header and legal ContentPageShell hero now render `<div>`/`<section>` (apps with their own top bar rendered two banners), the billing PricingPage heading/tier cards no longer use `<header>`, and AuthShellCardColumn gains `min-w-0` so wide auth forms no longer push pages past the mobile viewport.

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
