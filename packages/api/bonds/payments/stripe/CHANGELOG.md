# @molecule/api-payments-stripe

## 1.3.1

### Patch Changes

- Promote behavioral guarantees, error handling, and integration handoff contracts into package documentation.

## 1.3.0

### Minor Changes

- Harden authentication sessions, payment verification ownership, Web Push SSRF checks, health probe detail redaction, rate-limit scope isolation, SQLite permissions, PostgreSQL SSL URL detection, and push service-worker redirect sanitization.

## 1.2.15

### Patch Changes

- Harden API resource schema, query, date, and numeric bounds validation across 17 resource packages, wrap event-type availability rule replacement in a transaction, and register optional Mailgun and Stripe Connect webhook signing secrets.
- Guard non-string credentials and bcrypt password-length errors in user auth handlers without orphaning rows, and guard out-of-range timestamps before calling `toISOString()` across payment, e-signature, wearable, and crypto price bonds.
- Use case-insensitive webhook header lookups across payment adapters, support `STRIPE_CONNECT_WEBHOOK_SECRET` on Stripe Connect webhooks, and reject blank or non-positive RevenueCat replay tolerances.

## 1.2.14

### Patch Changes

- Fix request validation, error handling, provider compatibility, and peer dependency ranges across API packages.

## 1.2.13

### Patch Changes

- Types Stripe webhook and subscription fields while retaining the original payload.

## 1.2.12

### Patch Changes

- The docs name packages that exist, and the link-preview and oEmbed cache examples convert their millisecond TTL for `@molecule/api-cache`.

## 1.2.11

### Patch Changes

- Updated dependencies
  - @molecule/api-analytics@1.1.2

## 1.2.10

### Patch Changes

- Align generated API documentation with source declarations and signatures.

## 1.2.9

### Patch Changes

- Declare the peers this package loads on start-up as required instead of optional.

## 1.2.8

### Patch Changes

- Preserve authored TypeScript declarations in generated API documentation.

## 1.2.6

### Patch Changes

- 5315e5b: Changing the plan of an existing subscription now charges the prorated difference immediately and fails the whole change if the charge fails, instead of deferring it to the next renewal invoice. A subscription that is past due, unpaid, incomplete or paused is no longer changed in place.

## 1.2.5

### Patch Changes

- 9237172: api-analytics gains `trackBondFailure` — the standard bond failure telemetry (`bond.failure` events, best-effort and throttled) that makes every vendor-facing bond failure queryable. The email, S3 uploads and Stripe bonds emit it at their vendor failure boundaries, including swallowed ones like a webhook handler returning null.
- Updated dependencies [9237172]
  - @molecule/api-analytics@1.1.0

## 1.2.4

### Patch Changes

- Subscription updates set (and type) the seat quantity.

## 1.2.2

### Patch Changes

- 0882e98: `SubscriptionUpdateParams.items[]` now types the optional `quantity` a subscription update may set.

## 1.2.1

### Patch Changes

- b51ac6f: Checkout sessions now attach their metadata to the subscription they create, so subscription webhooks can be matched to the buying account on a first purchase.
- 5e282ef: Subscription updates now set the line item quantity explicitly, so a seat-count change applies and a switch to a flat-priced plan no longer inherits the old quantity.

## 1.2.0

### Minor Changes

- 40a3441: `createCheckoutSession` accepts a `quantity` for per-seat plans, and the idempotency key now includes it so changing the seat count starts a new session instead of replaying the previous one.

## 1.1.0

### Minor Changes

- Add `chargeOffSession` for capturing a payment from a saved card without the customer present. Resolves the customer's default card (falling back to their most recently attached one), confirms off-session, and returns a normalized outcome with the decline code when it fails. Requires a stable `idempotencyKey` so a retry inside Stripe's 24h window returns the original PaymentIntent instead of charging again.

## 1.0.3

### Patch Changes

- 8a62afc: Route Stripe calls through the outbound proxy when one is configured. The `stripe` SDK builds its own agent and reads no proxy variable, so on a host whose only egress path is a proxy every call failed with a bare connection error; the client now receives a CONNECT-capable agent via the SDK's `httpAgent` option, resolved against `https://api.stripe.com` so `NO_PROXY` is honoured. Nothing is passed when no proxy is configured.
- Updated dependencies [8b35739]
  - @molecule/api-proxy-agent@1.1.0

## 1.0.2

### Patch Changes

- 49f6145: Checkout now returns the buyer to the app's `/plan-updated` page instead of the API's verify endpoint, whose host holds no session cookie (the redirect answered 401 and the plan was never granted), and the session carries `client_reference_id` + `metadata.userId` so the resulting customer can be linked to the account that paid. `createCheckoutSession` accepts `clientReferenceId`. Requires `@molecule/api-payments` ^1.1.0.

## 1.0.1

### Patch Changes

- Ship the generated package documentation.

  1.0.0 published with `files: ["dist"]`, so no package carried a README and every
  npm page read "This package does not have a README". The generated doc (formerly
  MOLECULE.md, now README.md) is now included in the tarball, giving both humans and
  coding agents the full API reference from node_modules.

- Updated dependencies
  - @molecule/api-bond@1.0.1
  - @molecule/api-i18n@1.0.1
  - @molecule/api-jwt@1.0.1
  - @molecule/api-payments@1.0.1
  - @molecule/api-secrets@1.0.1
