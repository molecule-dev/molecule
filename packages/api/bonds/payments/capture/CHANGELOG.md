# @molecule/api-payments-capture

## 1.0.6

### Patch Changes

- Guard non-string credentials and bcrypt password-length errors in user auth handlers without orphaning rows, and guard out-of-range timestamps before calling `toISOString()` across payment, e-signature, wearable, and crypto price bonds.
- Use case-insensitive webhook header lookups across payment adapters, support `STRIPE_CONNECT_WEBHOOK_SECRET` on Stripe Connect webhooks, and reject blank or non-positive RevenueCat replay tolerances.

## 1.0.5

### Patch Changes

- Fix request validation, error handling, provider compatibility, and peer dependency ranges across API packages.

## 1.0.4

### Patch Changes

- In production a webhook signed with the development secret is refused with an error that names `PAYMENTS_CAPTURE_WEBHOOK_SECRET`. That secret is public, so anyone could sign with it: set a secret of your own wherever this provider serves real requests.

## 1.0.3

### Patch Changes

- Preserve authored TypeScript declarations in generated API documentation.

## 1.0.1

### Patch Changes

- c4c1e0e: Adds an end-to-end checklist for apps bonded to this provider: how to complete a checkout and deliver a signed webhook offline.
