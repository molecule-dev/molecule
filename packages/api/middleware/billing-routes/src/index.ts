/**
 * Drop-in `/billing/*` Express routes and `defineTiers()` helper for molecule.dev.
 *
 * Serves the complete `/billing/*` contract `@molecule/app-billing-react`
 * consumes (`GET /tiers`, `GET /status`, `POST /checkout`, `POST /cancel`, and
 * optional `POST /portal`), so `<PricingPage />`, `<BillingStatusBadge />`,
 * `usePricingTiers()`, and `useBillingStatus()` work against it with no gaps.
 * Wires to `@molecule/api-payments-stripe` (or any compatible `PaymentProvider`
 * plus `createPortalSession`) via the bond system.
 *
 * @example
 * ```typescript
 * import { createBillingRoutes, defineTiers } from '@molecule/api-billing-routes'
 *
 * const tiers = defineTiers([
 *   { id: 'free', name: 'Free', features: ['Up to 5 projects'], priceMonthly: 0 },
 *   {
 *     id: 'pro_monthly',
 *     name: 'Pro (Monthly)',
 *     features: ['Unlimited projects', 'Priority support'],
 *     priceMonthly: 1200,
 *     stripePriceId: process.env.STRIPE_PRICE_PRO_MONTHLY,
 *   },
 * ])
 *
 * // Mount under /api/billing so the app-side fetches to /api/billing/* line up.
 * app.use('/api/billing', createBillingRoutes({ tiers }))
 * ```
 *
 * @remarks
 * ### Behavioral Guarantees
 *
 * - **Account-level default vs workspace/tenant-scoped billing:** By default
 *   `GET /status` resolves the authenticated user via `resolveUserId`
 *   (`res.locals.session.userId`, returning `401` when missing) and reads
 *   account-level `users.planKey` (falling back to the first free tier when
 *   unset or `planExpiresAt` has passed). For workspace- or tenant-scoped SaaS
 *   billing, verify workspace membership (for example `getMembership(workspaceId,
 *   userId)` from `@molecule/api-resource-workspace`, denying non-members with
 *   `403`) before reading or mutating tenant entitlements, pass `resolveStatus`
 *   backed by the verified workspace's plan, and scope checkout/webhook subjects
 *   to that workspace so upgrading workspace A never grants access to workspace B.
 * - **Offline payment & webhook verification:** Never assume checkout
 *   immediately grants a paid plan. Verify billing flows offline with
 *   `@molecule/api-payments-capture` (`autoCompleteCheckout: false`,
 *   `completeCheckout`, `buildWebhookRequest`) through `handleWebhookEvent`,
 *   covering pending checkouts, declined payments, valid vs tampered webhook
 *   signatures, duplicate event idempotency, and out-of-order webhook events.
 * - **Route contract & price safety:** `GET /tiers` is public and returns
 *   `{ data: PricingTierEntry[] }`, exposing `stripePriceId` only when the
 *   bonded provider implements `updateSubscription`. `POST /checkout` rejects
 *   unknown `priceId` (`400`), `POST /portal` rejects off-origin return URLs,
 *   and error responses use `BillingErrorBody` (`{ code, message }`).
 *
 * ### Notes
 *
 * - Uses the bonded payments provider that can start a checkout
 *   (`updateSubscription`), preferring `'stripe'` when several can. Pass
 *   `provider` or `providerName` to override.
 * - Mount under `/api/billing` so the scaffolded Vite dev proxy forwards `/api`
 *   without rewriting.
 * - Naming: `@molecule/api-entitlements` exports a different `defineTiers`
 *   (registry-object signature); alias one if both are imported in one file.
 *
 * @module
 */

export * from './browser-guard.js'
export * from './routes.js'
export * from './secrets.js'
export * from './tiers.js'
export * from './types.js'
