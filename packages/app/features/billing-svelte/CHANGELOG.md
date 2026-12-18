# @molecule/app-billing-svelte

## 1.3.0

### Minor Changes

- Forward optional tier `description` and `features` through `GET /api/billing/tiers` and `PricingTierEntry`, automatically treat paid tiers missing `stripePriceId` as unavailable unless opted in with `unavailable: false`, and add per-state `Tier.actionLabels` without letting generic `actionLabel` replace the disabled Unavailable state.

## 1.2.0

### Minor Changes

- Support composable `children`, `className`, and compound sub-components across all frameworks

## 1.1.4

### Patch Changes

- Bind DOMPurify lazily with fail-closed SSR sanitization and listener cleanup in Quill, block backslash protocol-relative URLs in push-sw, and validate checkout redirect URLs across billing and pricing-page bindings.

## 1.1.3

### Patch Changes

- Handle non-array tier responses in `PricingPage` without throwing.

## 1.1.2

### Patch Changes

- Accepts the next major version of the framework binding.

## 1.1.1

### Patch Changes

- Snippets render with `{@render x?.()}`, so a component whose node prop the consumer stops passing renders nothing instead of throwing.

## 1.1.0

### Minor Changes

- Add the Vue, Solid, Svelte and Angular counterparts of `@molecule/app-billing-react`: the same exports and props, rendering the same DOM.
