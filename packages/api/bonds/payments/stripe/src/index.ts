/**
 * Stripe payment provider for molecule.dev.
 *
 * @see https://www.npmjs.com/package/stripe
 *
 * @remarks
 * ### Behavioral Guarantees
 *
 * - **Conditional atomic order claim:** verify `user_id === userId` and `status !== 'paid'`, then claim `checkout_attempt` via `WHERE id = orderId AND checkout_attempt IS NULL AND status != 'paid'` (`409` on 0 rows).
 * - **Checkout attempt metadata:** pass `{ orderId, checkoutAttempt }` in `createCheckoutSession({ metadata })` and `clientReferenceId` so Stripe echoes the claim nonce on completion and expiry webhooks.
 * - **Release matching claim on failure/expiry:** clear `checkout_attempt = NULL` via `WHERE id = orderId AND checkout_attempt = nonce` when `createCheckoutSession()` throws or on `checkout.session.expired`.
 * - **Raw-body webhook verification:** pass raw `req.rawBody` (or `await req.text()`, never parsed JSON) to `verifyWebhookSignature(rawBody, sig)` before trusting or acting on any webhook event.
 * - **Webhook `event.id` dedup & retries:** dedupe redelivered webhooks by `event.id` and return non-2xx when no matching order row exists (`affected === 0`) so Stripe retries instead of dropping paid charges.
 * - **Server pricing & missing keys:** use server-owned `priceId`, redirect buyers to `APP_ORIGIN`, and rethrow `isConfigNotConfiguredError` (`503`) when `STRIPE_SECRET_KEY` or webhook secret is unset.
 *
 * ### Notes
 *
 * Bond this as the payments provider so `@molecule/api-payments`'s `verifySubscription` (and
 * the payment resource) work server-side; don't call the Stripe SDK directly for
 * verification. Env: `STRIPE_SECRET_KEY` + `STRIPE_WEBHOOK_SECRET` are SERVER-ONLY; only the
 * publishable key (`pk_...`) is client-side.
 *
 * **You do NOT need molecule's Express app, the `bond()` wiring, or the UI packages to use
 * this: the functions below are framework-agnostic.** On a non-Express / non-molecule host
 * (Next.js App Router, serverless functions, Hono, Fastify), import them and call them from
 * your OWN route handlers:
 * `import { createCheckoutSession, verifyWebhookSignature, getSubscription } from '@molecule/api-payments-stripe'`.
 * They cover the whole flow: {@link createCheckoutSession} (server-owned `priceId`, so you
 * never take a price/amount from the client), {@link createPortalSession} (hosted Billing
 * Portal for payment-method updates/cancellation/invoices), {@link verifyWebhookSignature},
 * and the subscription getters/updaters. They carry the security contract (config-not-configured
 * errors, normalized status) for free, so reach for these instead of hand-rolling raw
 * `stripe` calls. In a Next.js App Router route, read the RAW webhook body with
 * `await req.text()` and the header with `req.headers.get('stripe-signature')`, then
 * `verifyWebhookSignature(rawBody, signature)` (the `express.raw(...)` note below is the
 * Express-host equivalent). Only `@molecule/api-billing-routes` (Express glue) and
 * `@molecule/app-billing-react` (molecule UI) are framework-coupled: skip THOSE on such a
 * host, but still use these bond functions underneath.
 *
 * Three things a weak Stripe integration gets wrong:
 *
 * - **The webhook body MUST be RAW for signature verification.** {@link verifyWebhookSignature}
 *   (Stripe's `constructEvent`) hashes the exact bytes, so a parsed-then-re-serialized body
 *   ALWAYS fails. In a molecule app you need NO special middleware: the always-included
 *   `@molecule/api-middleware-body-parser-express` already captures the unparsed body as
 *   `req.rawBody` (a string) on EVERY request, so pass `req.rawBody` + the `stripe-signature`
 *   header to {@link verifyWebhookSignature}. Do NOT add a route-specific `express.raw(...)` here:
 *   it is redundant and fights the global JSON parser (which has already consumed the stream and
 *   set `req.rawBody`). (ONLY on a NON-molecule Express host that lacks `req.rawBody` do you mount
 *   `express.raw({ type: 'application/json' })` before the JSON parser; on Next.js App Router read
 *   the raw body with `await req.text()`.) NEVER act on an unverified webhook body, because it is
 *   attacker-controlled.
 * - **Webhooks are redelivered: be idempotent.** Stripe retries until it gets a 2xx, so the
 *   same `event.id` can arrive twice. Dedupe on it (the payment record's
 *   `UNIQUE(platformKey, transactionId)` already blocks a double-grant), and return 2xx once
 *   handled so Stripe stops retrying. If a fulfillment lookup finds no matching order row
 *   (`affected === 0`), return non-2xx so Stripe retries instead of dropping a paid charge.
 * - **Claim owned orders conditionally before creating Checkout.** Because
 *   `createCheckoutSession()` crosses the network, two concurrent requests for the same unpaid
 *   order would otherwise mint two live Stripe sessions. Verify ownership first, atomically set
 *   a per-attempt `checkout_attempt` nonce only while `checkout_attempt IS NULL` and
 *   `status != 'paid'` (409 on 0 affected rows), store `{ orderId, checkoutAttempt }` in
 *   session metadata, and release the matching nonce on mint error or `checkout.session.expired`.
 *
 * Create checkout with SERVER-configured price ids ({@link createCheckoutSession}), never an
 * amount sent by the client.
 *
 * **Checkout returns the buyer to the APP, and the session must name the buyer.**
 * `paymentProvider.updateSubscription` builds `success_url` / `cancel_url` with
 * `resolveCheckoutRedirectUrls` from `@molecule/api-payments`, so Stripe returns to
 * `APP_ORIGIN/plan-updated?provider=stripe&sessionId={CHECKOUT_SESSION_ID}`. The page
 * then calls `POST /users/:id/verify-payment/stripe` with that id from an origin whose
 * cookies authenticate. Returning to a separate API host instead sends a top-level
 * redirect with NO credentials, so the callback answers 401 and the paid plan is never
 * granted. It also sets `client_reference_id` + `metadata.userId` to the app's user id;
 * they are how a webhook links the newly created `cus_...` to the account that paid on a
 * FIRST purchase, and without them nothing ever writes the customer id (so any
 * usage/metered billing keyed on it can never charge). Pass `clientReferenceId` when you
 * call {@link createCheckoutSession} yourself.
 *
 * **A missing `STRIPE_SECRET_KEY` is NOT the same as "no active subscription."**
 * `getClient()` throws a tagged config-not-configured error; `verifySubscription`,
 * `updateSubscription`, and `cancelSubscription` on {@link paymentProvider} detect
 * that tag (`isConfigNotConfiguredError` from `@molecule/api-payments`) and
 * RETHROW it instead of swallowing it into the same `null` / `{ updated: false }`
 * / `false` a genuine verification/update failure returns, so a caller (or its
 * own catch block) can tell "the operator forgot to set the secret" apart from
 * "this subscription/card is invalid" and surface the actionable 503 instead of
 * a generic 400/500.
 *
 * **Runs behind an outbound proxy when `HTTPS_PROXY` is set.** The `stripe` SDK
 * builds its own agent and reads no proxy variable, so on a host whose only
 * egress path is a proxy every call used to fail with a bare connection error.
 * This bond now passes a CONNECT-capable agent into the SDK's `httpAgent` hook
 * (`@molecule/api-proxy-agent`, resolved against `https://api.stripe.com` so
 * `NO_PROXY` is honoured). With no proxy configured nothing is passed and the
 * SDK keeps its own default agent, so a standalone app behaves exactly as before.
 * Allowlist `api.stripe.com` on the proxy.
 *
 * @example
 * ```typescript
 * // npm install @molecule/api-payments-stripe --workspace=api
 * // Env: STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET (server-side only; only
 * // the pk_... publishable key is client-side).
 * import { bond } from '@molecule/api-bond'
 * import { paymentProvider } from '@molecule/api-payments-stripe'
 *
 * // api/src/bonds/payments-stripe.ts, called from setupBonds(): powers
 * // hosted Checkout and server-verified subscription entitlement.
 * bond('payments', 'stripe', paymentProvider)
 * ```
 *
 * @module
 */

export * from './bondAdapter.js'
export * from './browser-guard.js'
export * from './connect.js'
export * from './provider.js'
export * from './secrets.js'
export * from './types.js'
