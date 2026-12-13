/**
 * Bond adapter for the Stripe payment provider.
 *
 * Wraps the Stripe SDK functions into a PaymentProvider-compatible interface
 * for use with the molecule.dev bond system.
 *
 * @module
 */

import crypto from 'crypto'

import { trackBondFailure } from '@molecule/api-analytics'
import { getLogger } from '@molecule/api-bond'
const logger = getLogger()
import { get } from '@molecule/api-bond'
import {
  type CreateSetupIntentParams,
  isConfigNotConfiguredError,
  type PaymentProvider,
  type PaymentRecordService,
  type ProviderPaymentMethod,
  resolveCheckoutRedirectUrls,
  type SetupIntentResult,
  type SubscriptionUpdateResult,
  type VerifiedSubscription,
  type WebhookEvent,
} from '@molecule/api-payments'

import {
  createCheckoutSession,
  createPortalSession as stripeCreatePortalSession,
  createSetupIntent as stripeCreateSetupIntent,
  detachPaymentMethod as stripeDetachPaymentMethod,
  getCheckoutSession,
  getSubscription,
  normalizeSubscription,
  normalizeSubscriptionStatus,
  retrievePaymentMethod as stripeRetrievePaymentMethod,
  updateSubscription as stripeUpdateSubscription,
  verifyWebhookSignature,
} from './provider.js'

/**
 * Maps Stripe webhook event types (e.g. `customer.subscription.created`) to
 * simplified event type strings (e.g. `created`, `renewed`, `canceled`).
 * @param eventType - The raw Stripe webhook event type string.
 * @returns A simplified event type like `'created'`, `'renewed'`, `'canceled'`, `'paused'`, `'expired'`, or `'trial_ending'`. Falls through to the raw type for unrecognized events.
 */
const mapStripeEventType = (eventType: string): string => {
  switch (eventType) {
    case 'customer.subscription.created':
      return 'created'
    case 'customer.subscription.updated':
      return 'renewed'
    case 'customer.subscription.deleted':
      return 'canceled'
    case 'customer.subscription.paused':
      return 'paused'
    case 'customer.subscription.resumed':
      return 'renewed'
    case 'customer.subscription.pending_update_applied':
      return 'renewed'
    case 'customer.subscription.pending_update_expired':
      return 'expired'
    case 'customer.subscription.trial_will_end':
      return 'trial_ending'
    default:
      return eventType
  }
}

/**
 * PaymentProvider-compatible adapter for Stripe.
 *
 * Wraps the Stripe SDK functions into a `PaymentProvider`-compatible object
 * for use with the molecule bond system. Supports subscription verification,
 * webhook handling, plan upgrades/downgrades, and cancellation.
 */
export const paymentProvider: PaymentProvider = {
  providerName: 'stripe',
  verifyFlow: 'subscription',
  notificationFlow: 'webhook',

  /**
   * Verifies a Stripe subscription by ID and returns a VerifiedSubscription.
   *
   * Accepts either a Subscription ID (`sub_xxx`) or a Checkout Session ID (`cs_xxx`).
   * If a Checkout Session ID is provided, it retrieves the session first to extract
   * the associated subscription ID.
   * @param subscriptionId - The Stripe subscription ID (`sub_xxx`) or checkout session ID (`cs_xxx`).
   * @returns The verified subscription with product, expiry, and renewal info, or `null` on failure.
   */
  async verifySubscription(subscriptionId: string): Promise<VerifiedSubscription | null> {
    try {
      // A Checkout Session ID (`cs_...`) only arrives via the per-user
      // post-checkout redirect (success_url), which is unguessable and bound to
      // the user who started checkout. A bare `sub_...` id, by contrast, can be
      // a value the caller merely learned, so the handler requires an ownership
      // match for it. Surface which path this was so `verifyPayment` can enforce
      // that distinction.
      const viaCheckoutSession = subscriptionId.startsWith('cs_')

      // If this is a Checkout Session ID (from post-checkout redirect), resolve to subscription
      let resolvedSubscriptionId = subscriptionId
      let sessionUserId: string | null | undefined
      if (viaCheckoutSession) {
        const session = await getCheckoutSession(subscriptionId)
        if (!session.subscription) {
          logger.error('Stripe checkout session has no subscription', { sessionId: subscriptionId })
          return null
        }
        resolvedSubscriptionId = session.subscription
        sessionUserId = session.clientReferenceId ?? null
      }

      const subscription = await getSubscription(resolvedSubscriptionId)

      if (!subscription) {
        return null
      }

      const normalized = normalizeSubscription(subscription)

      // Gate the grant on subscription status: only an active/trialing
      // subscription confers entitlement. A past_due/unpaid/canceled/incomplete
      // subscription must NOT re-grant the plan on demand.
      if (!normalized.isActive) {
        logger.info(
          `Stripe verifySubscription: subscription ${normalized.subscriptionId} is not active (status=${normalized.status}) — rejecting`,
        )
        return null
      }

      // Defense in depth: also reject if the current period has already elapsed
      // (when known). `isActive` already covers Stripe's authoritative status,
      // but an out-of-date period end is never a valid grant.
      if (normalized.currentPeriodEnd && normalized.currentPeriodEnd <= Date.now()) {
        logger.info(
          `Stripe verifySubscription: subscription ${normalized.subscriptionId} period has ended — rejecting`,
        )
        return null
      }

      // Apps register their plan catalogue with PRICE ids (the env-configured
      // `STRIPE_<APP>_…` values checkout is started with), while the
      // subscription reports the parent PRODUCT id — surface both so plan
      // resolution can match either.
      const rawItems = (normalized.rawData as Record<string, unknown>)?.items as
        { data?: Array<{ price?: { id?: string } }> } | undefined
      const verifiedPriceId = rawItems?.data?.[0]?.price?.id

      return {
        productId: normalized.productId,
        priceId: verifiedPriceId ? String(verifiedPriceId) : undefined,
        transactionId: normalized.subscriptionId,
        expiresAt: normalized.currentPeriodEnd
          ? new Date(normalized.currentPeriodEnd).toISOString()
          : undefined,
        autoRenews: normalized.willRenew,
        data: {
          customerId:
            typeof (normalized.rawData as Record<string, unknown>)?.customer === 'string'
              ? (normalized.rawData as Record<string, unknown>).customer
              : undefined,
          subscriptionId: normalized.subscriptionId,
          viaCheckoutSession,
          ...(viaCheckoutSession ? { sessionUserId } : {}),
        },
      }
    } catch (error) {
      trackBondFailure({ bond: 'payments-stripe', operation: 'verifySubscription', error })
      // A missing STRIPE_SECRET_KEY (getClient()) is a DIFFERENT failure than
      // "no active subscription" — rethrow so the resource handler's catch can
      // surface the actionable 503 instead of a generic 400. Swallowing it into
      // the same `null` a genuine verification failure returns makes an
      // operator's forgotten env var indistinguishable from "this subscription
      // isn't valid."
      if (isConfigNotConfiguredError(error)) {
        throw error
      }
      logger.error('Stripe bondAdapter verifySubscription error:', error)
      return null
    }
  },

  /**
   * Handles a Stripe webhook event by verifying the signature and parsing the payload.
   *
   * Expects an express-like request object with `body` (raw body as Buffer or string)
   * and `headers` containing `stripe-signature`.
   * @param req - An Express-like request object with `body` (or `rawBody`) and `headers['stripe-signature']`.
   * @returns A parsed webhook event with simplified type and subscription details, or `null` on failure.
   */
  async handleWebhookEvent(req: unknown): Promise<WebhookEvent | null> {
    try {
      const request = (req ?? {}) as {
        body: string | Buffer
        rawBody?: string | Buffer
        headers?: Record<string, string | string[] | undefined>
      }

      const rawBody = request.rawBody || request.body
      const hdrs = request.headers
      const sigKey = hdrs
        ? 'stripe-signature' in hdrs
          ? 'stripe-signature'
          : Object.keys(hdrs).find((k) => k.toLowerCase() === 'stripe-signature')
        : undefined
      const signature = sigKey && hdrs ? hdrs[sigKey] : undefined

      if (!rawBody || !signature) {
        logger.error('Stripe bondAdapter handleWebhookEvent: missing body or stripe-signature.')
        return null
      }

      const event = verifyWebhookSignature(
        rawBody,
        Array.isArray(signature) ? signature[0] : signature,
      )

      // Only process subscription-related events.
      if (!event.type.startsWith('customer.subscription.')) {
        return {
          type: event.type,
        }
      }

      const subscriptionData = event.data.object as Record<string, unknown>

      // Extract the product AND price IDs from the subscription items — apps
      // register plans by PRICE id (env-configured), so plan resolution needs
      // both candidates.
      const items = subscriptionData.items as {
        data?: Array<{ price?: { product?: string; id?: string } }>
      }
      const productId = items?.data?.[0]?.price?.product
        ? String(items.data[0].price.product)
        : undefined
      const priceId = items?.data?.[0]?.price?.id ? String(items.data[0].price.id) : undefined

      // Get period end from the subscription item (Stripe API 2025+ moved it
      // there). Webhook payload shape follows the API version PINNED ON THE
      // WEBHOOK ENDPOINT — older endpoints still send it top-level on the
      // subscription, so fall back to that rather than silently dropping the
      // expiry (a missing expiresAt reads downstream as "never expires").
      const subscriptionItem = (items?.data?.[0] ?? {}) as Record<string, unknown>
      const periodEnd = (subscriptionItem.current_period_end ??
        subscriptionData.current_period_end) as number | undefined
      const periodEndMs =
        typeof periodEnd === 'number' && periodEnd !== 0 ? periodEnd * 1000 : Number.NaN
      const expiresAt =
        Number.isFinite(periodEndMs) && Math.abs(periodEndMs) <= 8.64e15
          ? new Date(periodEndMs).toISOString()
          : undefined

      const autoRenews =
        event.type !== 'customer.subscription.deleted' &&
        !subscriptionData.canceled_at &&
        !subscriptionData.cancel_at_period_end

      // Surface the subscription status so the notification handler can enforce
      // the SAME entitlement gate as `verifySubscription`. `isActive` is derived
      // with the identical rule used by `normalizeSubscription` (active/trialing
      // only). Without this, a renewal-payment failure (Stripe fires a signed
      // `customer.subscription.updated` with status=past_due and an advanced
      // current_period_end) would extend premium for an unpaid cycle.
      const rawStatus =
        typeof subscriptionData.status === 'string' ? subscriptionData.status : undefined
      const status = normalizeSubscriptionStatus(rawStatus)
      const isActive = rawStatus === 'active' || rawStatus === 'trialing'

      return {
        type: mapStripeEventType(event.type),
        subscription: {
          customerId: subscriptionData.customer ? String(subscriptionData.customer) : undefined,
          productId,
          priceId,
          expiresAt,
          autoRenews,
          status,
          isActive,
        },
      }
    } catch (error) {
      trackBondFailure({ bond: 'payments-stripe', operation: 'handleWebhookEvent', error })
      logger.error('Stripe bondAdapter handleWebhookEvent error:', error)
      return null
    }
  },

  /**
   * Updates or creates a Stripe subscription for a user.
   *
   * 1. Looks up the user's existing Stripe subscription via PaymentRecordService.
   * 2. If found, updates the subscription to the new product/price.
   * 3. If not found, creates a Stripe Checkout session and returns the checkout URL.
   *    The session returns the buyer to the APP's `/plan-updated` page (never the
   *    API host — see `resolveCheckoutRedirectUrls`) and carries the user id as
   *    `client_reference_id` + `metadata.userId` so the resulting customer can be
   *    linked to the account that paid.
   *
   * Handles subscription updates and new checkout session creation.
   * @param params - The update parameters.
   * @param params.userId - The molecule user ID to update the subscription for.
   * @param params.newProductId - The Stripe Price ID of the new plan to switch to.
   * @param params.previousProductId - The Stripe Price ID of the current plan (unused, for logging context).
   * @returns An object with `updated: true` if the existing subscription was changed, or `checkoutUrl` if a new Checkout session was created.
   */
  async updateSubscription(params: {
    userId: string
    newProductId: string
    previousProductId?: string
    quantity?: number
  }): Promise<SubscriptionUpdateResult> {
    try {
      const records = get<PaymentRecordService>('paymentRecords')

      // Try to find an existing Stripe subscription for this user.
      if (records) {
        const payment = await records.findByUserId(params.userId, 'stripe')
        const subscriptionId =
          ((payment?.data as Record<string, unknown> | undefined)?.subscriptionId as
            string | undefined) ??
          (typeof payment?.transactionId === 'string' && payment.transactionId.startsWith('sub_')
            ? payment.transactionId
            : undefined)

        if (subscriptionId) {
          // Existing subscription found — update it with the new price.
          const subscription = await getSubscription(subscriptionId)

          // A plan change is a purchase, so it needs a subscription that is paid up (R134-H1).
          // A past-due, unpaid or incomplete one has a renewal that already failed (or a first
          // payment that never landed): changing its price would hand the buyer the paid plan
          // and a fresh period end without a payment. Refused — and NOT sent to a second
          // checkout, which would start a second subscription beside the unpaid one. A
          // subscription that is already over (canceled, incomplete_expired) falls through to a
          // new checkout, as before.
          const status = subscription?.status as string | undefined
          if (
            status &&
            !['active', 'trialing', 'canceled', 'incomplete_expired'].includes(status)
          ) {
            logger.warn('Plan change refused: the subscription is not paid up', {
              userId: params.userId,
              status,
            })
            return { updated: false }
          }

          if (
            subscription?.items?.data?.[0]?.id &&
            (status === 'active' || status === 'trialing' || status === undefined)
          ) {
            const updatedSubscription = await stripeUpdateSubscription(subscriptionId, {
              // Charge (or credit) the difference NOW and fail the whole update if the charge fails:
              // the default defers the prorated amount to the next renewal invoice, so an upgrade
              // would be granted before anything was paid (R134-H1).
              proration_behavior: 'always_invoice',
              payment_behavior: 'error_if_incomplete',
              items: [
                {
                  id: subscription.items.data[0].id,
                  price: params.newProductId,
                  // ALWAYS explicit, and 1 when the caller names no seats.
                  // Stripe keeps the existing quantity for any field an update
                  // omits, so leaving this off breaks a plan change in both
                  // directions: a subscriber raising their seat count pays the
                  // old one, and a team of five moving to a flat-priced plan
                  // keeps the 5 and is billed five times over for a plan that
                  // sells one of itself.
                  quantity: Math.max(1, Math.floor(params.quantity ?? 1)),
                },
              ],
            })

            if (updatedSubscription) {
              const subscriptionItem = updatedSubscription.items?.data?.[0]
              const itemPeriodEnd =
                subscriptionItem && 'current_period_end' in subscriptionItem
                  ? subscriptionItem.current_period_end
                  : undefined
              const periodEnd =
                typeof itemPeriodEnd === 'number' && Number.isFinite(itemPeriodEnd)
                  ? itemPeriodEnd
                  : updatedSubscription.current_period_end
              const expiresAt = periodEnd ? new Date(periodEnd * 1000).toISOString() : undefined

              return {
                updated: true,
                subscription: {
                  expiresAt,
                  autoRenews: !updatedSubscription.cancel_at_period_end,
                },
              }
            }
          }
        }
      }

      // No existing subscription — create a Stripe Checkout session.
      // Both redirect URLs point at the APP origin: the session cookie is set
      // for the app's host, so a top-level return to a separate API host
      // carries no credentials and the authenticated verify route answers 401
      // (the buyer pays and lands on an error page). The app's
      // `/plan-updated` page verifies with the `cs_…` id from the query
      // instead. Stripe rejects empty/relative URLs with `code: 'url_invalid'`,
      // so an unset APP_ORIGIN/ORIGIN falls back to localhost — fine in dev,
      // and warned about because it strands a deployed buyer.
      const redirects = resolveCheckoutRedirectUrls({
        provider: 'stripe',
        sessionIdToken: '{CHECKOUT_SESSION_ID}',
      })
      if (redirects.usingFallbackOrigin) {
        logger.warn(
          `Stripe checkout: APP_ORIGIN/ORIGIN not set — falling back to ${redirects.appOrigin} for redirect URLs (fine in dev, wrong in production).`,
        )
      }

      // Generate idempotency key from userId + priceId + QUANTITY + timestamp
      // window (5-min buckets). This prevents duplicate checkout sessions if the
      // user double-clicks or retries.
      //
      // The quantity has to be in the key. Without it, a buyer who picks 3
      // seats, goes back, and picks 5 within the same five minutes is handed
      // Stripe's cached session for THREE — they check out believing they bought
      // five, and the difference only surfaces as a support ticket.
      const timeWindow = Math.floor(Date.now() / (5 * 60 * 1000))
      const idempotencyKey = crypto
        .createHash('sha256')
        .update(
          `checkout:${params.userId}:${params.newProductId}:${params.quantity ?? 1}:${timeWindow}`,
        )
        .digest('hex')

      const session = await createCheckoutSession({
        priceId: params.newProductId,
        // Seats, on a per-seat plan. Without this the session bills ONE unit
        // however many the caller sold.
        quantity: params.quantity,
        successUrl: redirects.successUrl,
        cancelUrl: redirects.cancelUrl,
        // Bind the session to the buying account BOTH ways Stripe echoes an
        // app-side id back (top-level on `checkout.session.*`, and in
        // `metadata` on objects that carry no client_reference_id). This is
        // what lets a webhook link the new `cus_…` to the user on a FIRST
        // purchase, before any customer id is stored.
        clientReferenceId: params.userId,
        metadata: { userId: params.userId },
        idempotencyKey,
      })

      if (session?.id && session?.url) {
        return { updated: false, checkoutUrl: session.url }
      }

      return { updated: false }
    } catch (error) {
      trackBondFailure({ bond: 'payments-stripe', operation: 'updateSubscription', error })
      // See the matching comment in verifySubscription: a missing secret must
      // reach the caller as its real 503, not be flattened into the same
      // `{ updated: false }` a genuine update failure (e.g. Stripe declining
      // the card) returns.
      if (isConfigNotConfiguredError(error)) {
        throw error
      }
      logger.error('Stripe bondAdapter updateSubscription error:', error)
      return { updated: false }
    }
  },

  /**
   * Creates a Stripe SetupIntent so the frontend can confirm a card off-session.
   *
   * @param params - SetupIntent parameters (optional Stripe customer ID, metadata, idempotency key).
   * @returns The SetupIntent ID, client secret, and customer ID.
   */
  async createSetupIntent(params: CreateSetupIntentParams): Promise<SetupIntentResult> {
    return stripeCreateSetupIntent({
      customerId: params.customerId,
      metadata: params.metadata,
      idempotencyKey: params.idempotencyKey,
    })
  },

  /**
   * Retrieves a saved Stripe payment method and returns normalized card metadata.
   *
   * @param providerPaymentMethodId - The Stripe payment method ID (`pm_...`).
   * @returns Card brand/last4/exp, or `null` on failure.
   */
  async getPaymentMethod(providerPaymentMethodId: string): Promise<ProviderPaymentMethod | null> {
    return stripeRetrievePaymentMethod(providerPaymentMethodId)
  },

  /**
   * Detaches a Stripe saved payment method from its customer.
   *
   * @param providerPaymentMethodId - The Stripe payment method ID (`pm_...`).
   * @returns `true` on success, `false` on provider error.
   */
  async detachPaymentMethod(providerPaymentMethodId: string): Promise<boolean> {
    return stripeDetachPaymentMethod(providerPaymentMethodId)
  },

  /**
   * Cancels an existing Stripe subscription for a user.
   *
   * Looks up the subscription via PaymentRecordService, then sets
   * `cancel_at_period_end` to `true` so it expires at the end of the current billing cycle.
   * @param params - The cancellation parameters.
   * @param params.userId - The molecule user ID whose subscription should be canceled.
   * @returns `true` if the subscription was successfully set to cancel at period end, `false` otherwise.
   */
  async cancelSubscription(params: { userId: string }): Promise<boolean> {
    try {
      const records = get<PaymentRecordService>('paymentRecords')
      if (!records) return false

      const payment = await records.findByUserId(params.userId, 'stripe')
      const subscriptionId =
        ((payment?.data as Record<string, unknown> | undefined)?.subscriptionId as
          string | undefined) ??
        (typeof payment?.transactionId === 'string' && payment.transactionId.startsWith('sub_')
          ? payment.transactionId
          : undefined)

      if (!subscriptionId) return false

      const subscription = await getSubscription(subscriptionId)
      if (!subscription) return false

      const updated = await stripeUpdateSubscription(subscriptionId, {
        cancel_at_period_end: true,
      })

      return !!updated
    } catch (error) {
      trackBondFailure({ bond: 'payments-stripe', operation: 'cancelSubscription', error })
      // See the matching comment in verifySubscription.
      if (isConfigNotConfiguredError(error)) {
        throw error
      }
      logger.error('Stripe bondAdapter cancelSubscription error:', error)
      return false
    }
  },

  /**
   * Creates a Stripe Billing Portal session for the user so they can manage
   * payment methods, cancel, and view invoices in Stripe's hosted portal.
   * Resolves the user's Stripe customer ID from their payment record (stored
   * at checkout/verify time).
   *
   * @param params - The portal parameters.
   * @param params.userId - The molecule user ID to open the portal for.
   * @param params.returnUrl - URL Stripe returns the user to on exit.
   * @returns The portal session `{ id, url }`, or `null` when the user has no
   *   Stripe customer record or Stripe rejects the request.
   */
  async createPortalSession(params: {
    userId: string
    returnUrl?: string
  }): Promise<{ id: string; url: string } | null> {
    try {
      const records = get<PaymentRecordService>('paymentRecords')
      if (!records) return null

      const payment = await records.findByUserId(params.userId, 'stripe')
      const customerId = (payment?.data as Record<string, unknown>)?.customerId as string
      if (!customerId) return null

      return await stripeCreatePortalSession({
        customerId,
        returnUrl: params.returnUrl,
      })
    } catch (error) {
      trackBondFailure({ bond: 'payments-stripe', operation: 'createPortalSession', error })
      if (isConfigNotConfiguredError(error)) {
        throw error
      }
      logger.error('Stripe bondAdapter createPortalSession error:', error)
      return null
    }
  },
}
