# @molecule/api-payments-paypal

## 1.0.11

### Patch Changes

- Guard non-string credentials and bcrypt password-length errors in user auth handlers without orphaning rows, and guard out-of-range timestamps before calling `toISOString()` across payment, e-signature, wearable, and crypto price bonds.
- Use case-insensitive webhook header lookups across payment adapters, support `STRIPE_CONNECT_WEBHOOK_SECRET` on Stripe Connect webhooks, and reject blank or non-positive RevenueCat replay tolerances.

## 1.0.10

### Patch Changes

- Fix request validation, error handling, provider compatibility, and peer dependency ranges across API packages.

## 1.0.9

### Patch Changes

- Retains valid subscription fields when PayPal supplies an invalid next billing date.

## 1.0.8

### Patch Changes

- Rejections that were discarded silently are now logged, or kept as commented no-ops where ignoring them is correct.

## 1.0.7

### Patch Changes

- Align generated API documentation with source declarations and signatures.

## 1.0.6

### Patch Changes

- Declare the peers this package loads on start-up as required instead of optional.

## 1.0.5

### Patch Changes

- Preserve authored TypeScript declarations in generated API documentation.

## 1.0.2

### Patch Changes

- 49f6145: Approval now returns the buyer to the app's `/plan-updated` page instead of the API's verify endpoint, whose host holds no session cookie (the redirect answered 401 and the plan was never granted). Requires `@molecule/api-payments` ^1.1.0.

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
