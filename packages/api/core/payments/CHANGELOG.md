# @molecule/api-payments

## 1.2.4

### Patch Changes

- Fix request validation, error handling, provider compatibility, and peer dependency ranges across API packages.

## 1.2.3

### Patch Changes

- Preserve authored TypeScript declarations in generated API documentation.

## 1.2.0

### Minor Changes

- 40a3441: Add an optional `quantity` to `updateSubscription` so per-seat plans can bill more than one unit.

## 1.1.0

### Minor Changes

- 49f6145: Adds `resolveCheckoutRedirectUrls` and `resolveBillingPortalReturnUrl`, which build the URLs a hosted checkout or billing portal returns the buyer to from the APP origin (`APP_ORIGIN`/`ORIGIN`) — configurable with `PAYMENTS_PLAN_UPDATED_PATH`, `PAYMENTS_CHECKOUT_CANCEL_PATH` and `PAYMENTS_BILLING_RETURN_PATH`.

## 1.0.1

### Patch Changes

- Ship the generated package documentation.

  1.0.0 published with `files: ["dist"]`, so no package carried a README and every
  npm page read "This package does not have a README". The generated doc (formerly
  MOLECULE.md, now README.md) is now included in the tarball, giving both humans and
  coding agents the full API reference from node_modules.
