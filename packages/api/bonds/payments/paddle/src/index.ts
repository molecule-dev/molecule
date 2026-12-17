/**
 * Paddle payment provider for molecule.dev.
 *
 * Sells subscriptions through Paddle Billing (Paddle is the merchant of record:
 * it charges the customer, handles sales tax and sends the invoices) — checkout
 * links, verification, plan changes, cancellation, the customer portal and
 * signed webhooks.
 *
 * REST over the runtime's global `fetch` and `node:crypto` — no vendor SDK, no
 * HTTP dependency.
 *
 * Three things every Paddle integration has to get right:
 *
 * - **Register each plan with its Paddle PRICE id (`pri_…`) as
 *   `platformProductId`** and `platformKey: 'paddle'`. A product id (`pro_…`)
 *   cannot be checked out, and `updateSubscription` refuses one.
 * - **Checkout runs on YOUR page, with Paddle.js.** `updateSubscription`
 *   returns a `checkoutUrl` that is your Paddle default payment link plus
 *   `?_ptxn=txn_…`. That page must load Paddle.js with your client-side token;
 *   Paddle.js then opens the checkout by itself. Paddle has no server-side
 *   success URL.
 * - **Verify with the TRANSACTION id.** When Paddle.js fires
 *   `checkout.completed`, send `data.transaction_id` (`txn_…`) as
 *   `subscriptionId` to `POST /users/:id/verify-payment/paddle`. That is what
 *   grants the plan and stores the customer the webhooks are later matched by.
 *
 * @see https://developer.paddle.com/api-reference/overview
 *
 * @example
 * ```ts
 * import { bond } from '@molecule/api-bond'
 * import { paymentProvider } from '@molecule/api-payments-paddle'
 *
 * // Named bond: the user resource looks payment providers up by name.
 * bond('payments', 'paddle', paymentProvider)
 * ```
 *
 * @remarks
 * Facts to know BEFORE wiring this bond:
 *
 * - **Sandbox and live are separate Paddle accounts.** Each has its own API
 *   host, API key, webhook secret, client-side token, and price ids — nothing
 *   carries over. The bond calls the sandbox when `PADDLE_ENVIRONMENT=sandbox`
 *   or, with that unset, when the key starts with `pdl_sdbx_`; otherwise it
 *   calls production. A key from the other environment than
 *   `PADDLE_ENVIRONMENT` names is refused before any request, with the fix in
 *   the error. A payment record written in one environment does not exist in
 *   the other, so clear test users' payment records when going live.
 * - **`PADDLE_API_KEY` is the server-side API key, not the client-side token.**
 *   The client-side token (`live_…` / `test_…`) goes to Paddle.js in the
 *   browser and cannot call the API. The key needs the subscription (read and
 *   write), transaction (read and write) and customer portal session (write)
 *   permissions.
 * - **Set a default payment link, or checkout cannot start.** Paddle → Checkout
 *   → Checkout settings → Default payment link, on an approved domain. Until it
 *   is set, creating a transaction fails with
 *   `transaction_default_checkout_url_not_set` and `updateSubscription` returns
 *   `{ updated: false }`.
 * - **Do not open a checkout from the browser with only price ids.** Start it
 *   with `updateSubscription` (the user resource's plan-update route does). The
 *   transaction it creates carries `custom_data.userId`, and `verifySubscription`
 *   reports that id as `data.sessionUserId` — the resource layer grants a first
 *   purchase only to that user. A transaction with no user id on it is refused,
 *   so a transaction id someone merely learned is worth nothing.
 * - **`checkout.completed` can fire before the subscription exists.** The
 *   transaction is `paid` first and `completed` (with a `subscription_id`) a
 *   moment later. `verifySubscription` re-reads the transaction for a few
 *   seconds ({@link getSettledTransaction}); if it still has no subscription
 *   the verify fails and the client should retry.
 * - **One-time purchases are out of scope.** A transaction that creates no
 *   subscription verifies as `null`.
 * - **Webhooks are verified with `PADDLE_WEBHOOK_SECRET`, and there is no
 *   fallback.** Point a Paddle notification destination at
 *   `{apiUrl}/api/users/payment-notification/paddle`, select the
 *   `subscription.*` events, and copy the destination's secret key
 *   (`pdl_ntfset_…`). Without the secret, `handleWebhookEvent` rejects every
 *   request (Paddle retries later) rather than accept a plan grant from an
 *   unauthenticated POST.
 * - **The signature covers the RAW request bytes.** `JSON.parse` →
 *   `JSON.stringify` changes them and fails verification on valid requests, so
 *   the route must expose `req.rawBody` (`express.raw()`, or the `verify` hook
 *   of `express.json()`).
 * - **The replay window is 300 seconds.** Paddle's own SDKs default to 5, which
 *   rejects every webhook on a host whose clock is a few seconds off. Change it
 *   with `PADDLE_WEBHOOK_TOLERANCE_SECONDS`.
 * - **Entitlement follows the subscription's status, not the event name.**
 *   Paddle reports renewals, plan changes and scheduled cancellations all as
 *   `subscription.updated`, delivers events out of order, and redelivers failed
 *   ones for days. `handleWebhookEvent` therefore re-reads the subscription
 *   from the API and reports its CURRENT state (falling back to the signed
 *   payload if the read fails). Only a `canceled` status revokes; `past_due`
 *   and `paused` neither grant nor revoke, so the plan lapses at the end of the
 *   period already paid for.
 * - **Canceling keeps the paid period.** `cancelSubscription` schedules the
 *   cancellation for the end of the billing period: the status stays `active`
 *   and `autoRenews` turns `false`. A canceled Paddle subscription cannot be
 *   brought back — the customer checks out again.
 * - **Refunds do not revoke by themselves.** `transaction.*` and `adjustment.*`
 *   events are reported by type with no subscription attached. Cancel the
 *   subscription when you refund it if access should end.
 * - **A plan change bills the difference immediately** and is abandoned when
 *   that payment fails. It is refused for a `past_due` or `paused`
 *   subscription, and for a price change during a trial (Paddle allows only
 *   quantity changes there). A subscription that is scheduled to cancel is
 *   un-canceled by a plan change.
 * - **The customer portal has no return URL.** `createPortalSession` ignores
 *   `returnUrl` and returns the portal's overview link, which signs the
 *   customer in. Open it in a new tab.
 * - **A missing `PADDLE_API_KEY` throws a tagged config error BEFORE any network
 *   call** (`isConfigNotConfiguredError` from `@molecule/api-payments`), and the
 *   adapter rethrows it rather than swallowing it into the same `null` an
 *   invalid subscription returns. Every other Paddle failure surfaces as
 *   {@link PaddleApiError}, which carries the vendor `status` and `code` but is
 *   deliberately NOT tagged, so the API answers its own generic error instead of
 *   echoing Paddle's.
 * - **Point the base URL somewhere else with `PADDLE_BASE_URL`** (a broker, a
 *   compatible endpoint, a test double). It replaces the host for both
 *   environments; the defaults are `https://api.paddle.com` and
 *   `https://sandbox-api.paddle.com`.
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
