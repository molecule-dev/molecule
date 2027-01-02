# @molecule/api-billing-routes

## 1.3.1

### Patch Changes

- Report all independent class-name remedies in a single lint pass, normalize edit replacement arguments with conflict rejection, add configurable booking authorizers and atomic status transitions, and update package documentation.

## 1.3.0

### Minor Changes

- Forward optional tier `description` and `features` through `GET /api/billing/tiers` and `PricingTierEntry`, automatically treat paid tiers missing `stripePriceId` as unavailable unless opted in with `unavailable: false`, and add per-state `Tier.actionLabels` without letting generic `actionLabel` replace the disabled Unavailable state.

## 1.2.0

### Minor Changes

- `GET /status` reports the user's stored plan, the routes use whichever bonded payments provider can check out, prices are listed for sale only when that provider can sell them, and a provider's missing-secret error is passed through.

## 1.1.5

### Patch Changes

- The README lists every member of long type declarations and keeps long descriptions whole.

## 1.1.4

### Patch Changes

- Preserve authored TypeScript declarations in generated API documentation.

## 1.1.2

### Patch Changes

- 240411e: Declares `@molecule/api-logger` as a peer dependency.

## 1.1.0

### Minor Changes

- 49f6145: `POST /portal` no longer passes a caller-supplied `returnUrl` straight to the payment provider — the provider renders it as a link on its own domain, so an arbitrary one was an open redirect. Send an app-relative `returnPath` instead; a `returnUrl` is honored only when it is already on the app origin.

## 1.0.1

### Patch Changes

- Ship the generated package documentation.

  1.0.0 published with `files: ["dist"]`, so no package carried a README and every
  npm page read "This package does not have a README". The generated doc (formerly
  MOLECULE.md, now README.md) is now included in the tarball, giving both humans and
  coding agents the full API reference from node_modules.

- Updated dependencies
  - @molecule/api-bond@1.0.1
  - @molecule/api-payments@1.0.1
  - @molecule/api-secrets@1.0.1
