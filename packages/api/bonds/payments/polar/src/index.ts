/**
 * Polar payment provider for molecule.dev.
 *
 * Sells subscriptions and one-time purchases through Polar (polar.sh), a
 * Merchant of Record: hosted checkout, server-side verification, in-place plan
 * and seat changes, cancellation, the hosted Customer Portal, and signed
 * webhooks. REST over the runtime's global `fetch` and `node:crypto` — no
 * vendor SDK, no HTTP dependency.
 *
 * Three facts decide whether an integration works at all:
 *
 * - **Register plans under Polar PRODUCT ids.** Polar sells products — a
 *   checkout is started with a product id and a subscription reports one — so
 *   `updateSubscription`'s `newProductId` and every plan's `platformProductId`
 *   are product ids (UUIDs from Polar dashboard → Products), not price ids.
 * - **Start every purchase with `updateSubscription`.** It creates the checkout
 *   bound to the buying user, and returns the buyer to the app's
 *   `/plan-updated?provider=polar&sessionId=<checkout id>` page, which calls
 *   `POST /users/:id/verify-payment/polar`. A checkout made any other way (a
 *   Polar checkout link, the dashboard) carries no user and cannot be claimed.
 * - **Point a Polar webhook at `/api/users/payment-notification/polar`** with
 *   every `subscription.*` event plus `order.refunded`. Renewals, cancellations
 *   and revocations reach the app no other way.
 *
 * @see https://polar.sh/docs/api-reference/current/introduction
 *
 * @example
 * ```ts
 * // Env: POLAR_ACCESS_TOKEN, POLAR_WEBHOOK_SECRET (server-side only), and
 * // POLAR_ENVIRONMENT=sandbox while testing.
 * import { bond } from '@molecule/api-bond'
 * import { paymentProvider } from '@molecule/api-payments-polar'
 *
 * // api/src/bonds/payments-polar.ts, called from setupBonds() — powers hosted
 * // checkout and server-verified subscription entitlement.
 * bond('payments', 'polar', paymentProvider)
 * ```
 *
 * @remarks
 * Facts to know BEFORE wiring this bond:
 *
 * - **Returning to the success URL is NOT proof of payment.** Anyone can open
 *   that URL. `verifySubscription` looks the checkout up with Polar and grants
 *   only when it `succeeded` (`confirmed` means the payment is still
 *   processing) AND the subscription it created is `active` or `trialing`.
 * - **`verifySubscription` takes a checkout id OR a subscription id.** Both are
 *   UUIDs with nothing to tell them apart, so the id is tried as a checkout
 *   first. A checkout result carries `data.viaCheckoutSession: true` and
 *   `data.sessionUserId` (the user the checkout was created for); a bare
 *   subscription id carries neither, so the verify route accepts it only for
 *   the account already linked to that Polar customer.
 * - **An access token belongs to ONE environment and ONE organization.**
 *   `POLAR_ENVIRONMENT=sandbox` switches the bond to
 *   `https://sandbox-api.polar.sh/v1`, and needs a token, products and a
 *   webhook secret created in the sandbox dashboard. Any other value than
 *   `production` or `sandbox` throws a tagged config error instead of calling
 *   production with a sandbox token. The token needs the scopes
 *   `checkouts:read`, `checkouts:write`, `subscriptions:read`,
 *   `subscriptions:write`, `orders:read`, `products:read` and
 *   `customer_sessions:write`.
 * - **Every request is pinned to API version `2026-10`** with the
 *   `Polar-Version` header. Polar serves unpinned requests with its "Current"
 *   version, which changes every quarter, and retires each version about nine
 *   months after release. A retired version surfaces as a
 *   {@link PolarApiError} with code `ApiVersionNotServed`; set
 *   `POLAR_API_VERSION` to a supported version until you upgrade this package.
 * - **The webhook signature covers the RAW request bytes.** `JSON.parse` →
 *   `JSON.stringify` changes them, so `handleWebhookEvent` needs `req.rawBody`
 *   (a string or Buffer) and rejects a body that is already an object. A
 *   molecule app's body parser captures `req.rawBody` on every request; on
 *   another Express host mount `express.raw({ type: 'application/json' })` for
 *   the webhook route.
 * - **`POLAR_WEBHOOK_SECRET` works in both of Polar's signing schemes.** For a
 *   secret generated on or after 8 September 2026 the HMAC key is the
 *   base64-decoded part after `whsec_`; for an older one it is the UTF-8 bytes
 *   of the whole secret. The secret alone does not say which, so both keys are
 *   tried, as Polar's own SDKs do. Paste the secret exactly as the dashboard
 *   shows it.
 * - **Webhook authentication is fail-closed.** With `POLAR_WEBHOOK_SECRET`
 *   unset, a missing `webhook-id` / `webhook-timestamp` / `webhook-signature`
 *   header, a bad signature, or a timestamp more than 5 minutes from now,
 *   `handleWebhookEvent` returns `null` and the route answers 400 so Polar
 *   retries. Polar disables an endpoint after 10 consecutive failed events.
 * - **Webhooks arrive out of order and are redelivered with their original
 *   payload.** A subscription event therefore RE-FETCHES the subscription and
 *   reports its current state; the payload only names it. That needs
 *   `POLAR_ACCESS_TOKEN` to belong to the same organization and environment as
 *   the webhook endpoint — otherwise the event is rejected, not guessed at.
 *   `webhook-id` is the same on every retry of one event if you deduplicate.
 * - **A Polar `subscription.canceled` is usually NOT a revocation.** A customer
 *   who cancels keeps access until the period ends, and the subscription stays
 *   `active` until then — that maps to `unsubscribed`, which leaves the plan in
 *   place and reports `autoRenews: false`. Only an ended subscription maps to a
 *   revoking type (`revoked`, `canceled`, `expired`). `past_due` maps to
 *   `billing_issue` and `paused` to `paused`; neither extends the plan.
 * - **A refund does not end a Polar subscription.** `order.refunded` revokes
 *   (as `refund`) only for a FULLY refunded one-time purchase. To end a
 *   subscription, cancel or revoke it — that fires the subscription events.
 * - **Polar has no generic quantity.** `updateSubscription`'s `quantity` is
 *   sent as `seats` for a seat-based price and `units` for a unit-based price.
 *   More than one of a product with neither is REFUSED rather than billed as
 *   one. Omitting `quantity` leaves an existing subscription's count alone.
 * - **A plan change is charged immediately.** An in-place change uses Polar's
 *   `invoice` proration, so a failed charge changes nothing and returns
 *   `{ updated: false }`. A subscription scheduled to cancel is un-canceled
 *   first — Polar refuses to change one, and choosing a plan means staying.
 *   A `past_due`, `paused`, `trial_ended` or `incomplete` subscription is
 *   refused: the customer settles it in the Customer Portal.
 * - **`cancelSubscription` cancels at period end.** The customer keeps what
 *   they paid for. A subscription with no paid period left (`past_due`,
 *   `paused`, `trial_ended`, `incomplete`) is revoked immediately instead, so
 *   a payment retry cannot charge someone who asked to cancel.
 * - **One-time purchases verify through their order.** A succeeded checkout
 *   with no subscription is granted with no expiry, and only while its order
 *   is `paid` or `partially_refunded` — a checkout stays `succeeded` after a
 *   refund, so the order is what stops a refunded buyer re-verifying.
 * - **Payment methods live in Polar's Customer Portal.** `createPortalSession`
 *   returns a pre-authenticated link to it. There is no SetupIntent or saved
 *   card API here: Polar is the Merchant of Record and holds the card.
 * - **A missing `POLAR_ACCESS_TOKEN` throws a tagged config error BEFORE any
 *   network call** (`isConfigNotConfiguredError` from `@molecule/api-payments`),
 *   and the adapter rethrows it rather than swallowing it into the same `null`
 *   an unpaid purchase returns. Every other Polar failure surfaces as
 *   {@link PolarApiError}, which carries the vendor `status`, `code` and `body`
 *   but is deliberately NOT tagged, so the API answers its own generic error
 *   instead of echoing Polar's.
 * - **Point the base URL somewhere else with `POLAR_BASE_URL`** (a broker, a
 *   compatible endpoint, a test double). It overrides `POLAR_ENVIRONMENT` and
 *   must include the `/v1` segment. Each request is aborted after 8 seconds.
 *
 * @module
 */

export * from './bondAdapter.js'
export * from './browser-guard.js'
export * from './provider.js'
export * from './secrets.js'
export * from './signature.js'
export * from './types.js'
export * from './webhook.js'
