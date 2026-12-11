# @molecule/api-payments-revenuecat

## 1.0.7

### Patch Changes

- Guard non-string credentials and bcrypt password-length errors in user auth handlers without orphaning rows, and guard out-of-range timestamps before calling `toISOString()` across payment, e-signature, wearable, and crypto price bonds.
- Use case-insensitive webhook header lookups across payment adapters, support `STRIPE_CONNECT_WEBHOOK_SECRET` on Stripe Connect webhooks, and reject blank or non-positive RevenueCat replay tolerances.

## 1.0.6

### Patch Changes

- Rejections that were discarded silently are now logged, or kept as commented no-ops where ignoring them is correct.

## 1.0.5

### Patch Changes

- Align generated API documentation with source declarations and signatures.

## 1.0.4

### Patch Changes

- Declare the peers this package loads on start-up as required instead of optional.

## 1.0.3

### Patch Changes

- Preserve authored TypeScript declarations in generated API documentation.
