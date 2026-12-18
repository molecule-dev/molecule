# @molecule/app-billing-react

## 4.4.0

### Minor Changes

- Forward optional tier `description` and `features` through `GET /api/billing/tiers` and `PricingTierEntry`, automatically treat paid tiers missing `stripePriceId` as unavailable unless opted in with `unavailable: false`, and add per-state `Tier.actionLabels` without letting generic `actionLabel` replace the disabled Unavailable state.

## 4.3.0

### Minor Changes

- Support composable `children`, `className`, and compound sub-components across all frameworks

## 4.2.3

### Patch Changes

- Bind DOMPurify lazily with fail-closed SSR sanitization and listener cleanup in Quill, block backslash protocol-relative URLs in push-sw, and validate checkout redirect URLs across billing and pricing-page bindings.

## 4.2.2

### Patch Changes

- Handle non-array tier responses in `PricingPage` without throwing.

## 4.2.1

### Patch Changes

- Accepts the next major version of the framework binding.

## 4.2.0

### Minor Changes

- Render with the renderer-neutral elements, so the component also renders on React Native; it peers on `@molecule/app-ui-react` 4.4.

## 4.1.0

### Minor Changes

- Pricing period and billed labels now come from new label helpers that use literal translation keys, and the locale bond adds those keys in every language.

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

## 1.0.4

### Patch Changes

- e15c19a: Fleet audit fixes: stop emitting secondary `<header>` elements from shared shells — the auth brand header and legal ContentPageShell hero now render `<div>`/`<section>` (apps with their own top bar rendered two banners), the billing PricingPage heading/tier cards no longer use `<header>`, and AuthShellCardColumn gains `min-w-0` so wide auth forms no longer push pages past the mobile viewport.

## 1.0.3

### Patch Changes

- 04d3f3b: Every labelled button renders through `cm.button()`; none is hand-styled. Visual parity with the design system, no API change.

## 1.0.1

### Patch Changes

- Ship the generated package documentation.

  1.0.0 published with `files: ["dist"]`, so no package carried a README and every
  npm page read "This package does not have a README". The generated doc (formerly
  MOLECULE.md, now README.md) is now included in the tarball, giving both humans and
  coding agents the full API reference from node_modules.

- Updated dependencies
  - @molecule/app-http@1.0.1
  - @molecule/app-react@1.0.1
  - @molecule/app-ui@1.0.1
  - @molecule/app-ui-react@1.0.1
