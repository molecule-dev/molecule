/**
 * Bond adapter for the Polar payment provider.
 *
 * Wraps the Polar REST functions into the standardized PaymentProvider
 * interface used by `@molecule/api-bond`.
 *
 * @module
 */

import { get, getLogger } from '@molecule/api-bond'
import {
  isConfigNotConfiguredError,
  type PaymentProvider,
  type PaymentRecordService,
  resolveBillingPortalReturnUrl,
  resolveCheckoutRedirectUrls,
  type SubscriptionUpdateResult,
  type VerifiedSubscription,
  type WebhookEvent,
} from '@molecule/api-payments'

import {
  createCheckoutSession,
  createCustomerSession,
  getCheckoutSession,
  getProduct,
  getQuantityField,
  getSubscription,
  getSubscriptionExpiresAt,
  getSubscriptionPriceId,
  isSubscriptionActive,
  listCheckoutOrders,
  POLAR_CHECKOUT_ID_PLACEHOLDER,
  POLAR_PROVIDER_NAME,
  updateSubscription as polarUpdateSubscription,
  willSubscriptionRenew,
} from './provider.js'
import type { PolarCheckout, PolarSubscription } from './types.js'
import { authenticateWebhook, parseWebhookEvent } from './webhook.js'

const logger = getLogger()

/**
 * Subscription statuses that are over for good. A new purchase starts a new
 * subscription; there is nothing left to change or cancel.
 */
const ENDED_STATUSES = new Set(['canceled', 'unpaid', 'incomplete_expired'])

/**
 * Order statuses that mean the buyer paid and still holds what they bought. A
 * fully `refunded` order is deliberately absent.
 */
const PAID_ORDER_STATUSES = new Set(['paid', 'partially_refunded'])

/**
 * Reads one of the ids `verifySubscription` stored on a payment record.
 *
 * @param data - The payment record's `data`, as returned by `PaymentRecordService.findByUserId`.
 * @param key - Which id to read.
 * @returns The id, or `undefined` when the record holds none.
 */
const readStoredId = (data: unknown, key: 'subscriptionId' | 'customerId'): string | undefined => {
  const value = (data as Record<string, unknown> | null | undefined)?.[key]
  return typeof value === 'string' && value ? value : undefined
}

/**
 * Turns a caller's quantity into a whole number Polar accepts.
 *
 * @param quantity - The requested number of seats or units, if any.
 * @returns The quantity floored and raised to at least 1, or `undefined` when none was given.
 */
const normalizeQuantity = (quantity: number | undefined): number | undefined =>
  typeof quantity === 'number' && Number.isFinite(quantity)
    ? Math.max(1, Math.floor(quantity))
    : undefined

/**
 * Builds the verification result for a subscription, or rejects it.
 *
 * @param subscription - The subscription, freshly fetched from Polar.
 * @param checkout - The succeeded checkout session it was reached through, when the caller submitted a checkout id.
 * @returns The verified subscription, or `null` when it does not currently confer access.
 */
const toVerifiedSubscription = (
  subscription: PolarSubscription,
  checkout?: PolarCheckout,
): VerifiedSubscription | null => {
  // Gate the grant on the subscription's own state: only `active`/`trialing`
  // with a period end still ahead confers the plan. `past_due`, `paused`,
  // `trial_ended`, `canceled` and `incomplete` must not re-grant on demand.
  if (!isSubscriptionActive(subscription)) {
    logger.info(
      `Polar verification: subscription ${subscription.id} does not confer access (status=${subscription.status}) — rejecting`,
    )
    return null
  }

  return {
    productId: subscription.product_id,
    // Polar sells products, so plans are registered by product id; the price id
    // rides along for catalogues registered by price.
    priceId: getSubscriptionPriceId(subscription),
    transactionId: subscription.id,
    expiresAt: getSubscriptionExpiresAt(subscription),
    autoRenews: willSubscriptionRenew(subscription),
    data: {
      // Persisted by the resource layer as the payment record's customer id,
      // which is how the webhook path (`findByCustomerData`) finds this user
      // again, and `subscriptionId` is how plan changes and cancellation do.
      customerId: subscription.customer_id,
      subscriptionId: subscription.id,
      viaCheckoutSession: checkout !== undefined,
      ...(checkout
        ? {
            checkoutId: checkout.id,
            // The user the checkout was created for. The verify route refuses
            // the grant unless this is the account asking for it.
            sessionUserId: checkout.external_customer_id ?? null,
          }
        : {}),
    },
  }
}

/**
 * Verifies a succeeded checkout that created no subscription — a one-time
 * purchase — through the order it created.
 *
 * @param checkout - A checkout session whose status is `succeeded`.
 * @returns The verified purchase, or `null` when the checkout has no paid, unrefunded order.
 */
const verifyCheckoutOrder = async (
  checkout: PolarCheckout,
): Promise<VerifiedSubscription | null> => {
  // A checkout stays `succeeded` after its order is refunded, so the ORDER is
  // what says whether the buyer still holds the purchase. Without this a
  // refunded buyer could re-verify the same checkout id to get the plan back.
  const orders = await listCheckoutOrders(checkout.id)
  const order = orders.find((candidate) => PAID_ORDER_STATUSES.has(candidate.status))
  if (!order) {
    logger.info(
      `Polar verification: checkout ${checkout.id} has no paid, unrefunded order — rejecting`,
    )
    return null
  }

  // The checkout can report `succeeded` a moment before it lists its
  // subscription. The order already names it — verify THAT, so a subscription
  // is never granted as a purchase with no expiry.
  if (order.subscription_id) {
    const subscription = await getSubscription(order.subscription_id)
    return subscription ? toVerifiedSubscription(subscription, checkout) : null
  }

  const productId = order.product_id ?? checkout.product_id
  if (!productId) {
    logger.error(`Polar verification: order ${order.id} names no product — rejecting`)
    return null
  }

  return {
    productId,
    priceId: checkout.product_price_id ?? undefined,
    transactionId: order.id,
    autoRenews: false,
    data: {
      customerId: order.customer_id,
      orderId: order.id,
      checkoutId: checkout.id,
      viaCheckoutSession: true,
      sessionUserId: checkout.external_customer_id ?? null,
    },
  }
}

/**
 * Puts a scheduled cancellation back after a plan change that undid it failed.
 * Best-effort: the failure that caused this is the one the caller reports.
 *
 * @param subscriptionId - The Polar subscription id.
 */
const restoreCancellation = async (subscriptionId: string): Promise<void> => {
  try {
    await polarUpdateSubscription(subscriptionId, { cancel_at_period_end: true })
  } catch (error) {
    logger.error(
      `Polar updateSubscription: could not restore the scheduled cancellation of subscription ${subscriptionId} after a failed change — it will now renew:`,
      error,
    )
  }
}

/**
 * Moves a running subscription to another product and/or quantity in place.
 *
 * @param subscription - The customer's `active` or `trialing` subscription.
 * @param newProductId - The Polar product id to move to.
 * @param quantity - The seats or units to bill, when the caller named any.
 * @returns The update result, carrying the subscription's new expiry and renewal state.
 */
const changeSubscription = async (
  subscription: PolarSubscription,
  newProductId: string,
  quantity: number | undefined,
): Promise<SubscriptionUpdateResult> => {
  const wasCanceling = subscription.cancel_at_period_end === true
  let current = subscription

  // Polar refuses plan and quantity changes on a subscription scheduled to
  // cancel. Choosing a plan — even the one they are on — is the customer
  // saying they want to stay, so the scheduled cancellation is undone first.
  if (wasCanceling) {
    current = await polarUpdateSubscription(subscription.id, { cancel_at_period_end: false })
  }

  let changed = false
  try {
    if (current.product_id !== newProductId) {
      current = await polarUpdateSubscription(subscription.id, {
        product_id: newProductId,
        // Charge (or credit) the difference NOW: Polar answers 402 and changes
        // nothing when the charge fails. Any deferred behaviour would grant an
        // upgrade before anything was paid for it.
        proration_behavior: 'invoice',
      })
      changed = true
    }

    // A plan change and a quantity change are separate requests in Polar. The
    // subscription says which kind of quantity it carries.
    if (quantity !== undefined) {
      if (typeof current.seats === 'number' && current.seats !== quantity) {
        current = await polarUpdateSubscription(subscription.id, {
          seats: quantity,
          proration_behavior: 'invoice',
        })
        changed = true
      } else if (typeof current.units === 'number' && current.units !== quantity) {
        current = await polarUpdateSubscription(subscription.id, {
          units: quantity,
          proration_behavior: 'invoice',
        })
        changed = true
      }
    }
  } catch (error) {
    // Nothing changed, so the customer is where they started except for the
    // cancellation undone above — put it back rather than leave them renewing
    // a plan they had canceled.
    if (wasCanceling && !changed) await restoreCancellation(subscription.id)
    throw error
  }

  return {
    updated: true,
    subscription: {
      expiresAt: getSubscriptionExpiresAt(current),
      autoRenews: willSubscriptionRenew(current),
    },
  }
}

/**
 * PaymentProvider-compatible adapter for Polar.
 *
 * Implements `verifySubscription` (checkout sessions, subscriptions and
 * one-time purchases), `handleWebhookEvent` (signed Standard Webhooks),
 * `updateSubscription` (hosted checkout, in-place plan and quantity changes),
 * `cancelSubscription` and `createPortalSession` from the PaymentProvider
 * interface.
 */
export const paymentProvider: PaymentProvider = {
  providerName: POLAR_PROVIDER_NAME,
  verifyFlow: 'subscription',
  notificationFlow: 'webhook',

  /**
   * Verifies a Polar purchase by id and returns a normalized
   * VerifiedSubscription.
   *
   * Accepts either a CHECKOUT SESSION id — what replaces `{CHECKOUT_ID}` in the
   * success URL — or a SUBSCRIPTION id. Both are UUIDs with nothing to tell
   * them apart, so the id is looked up as a checkout first and as a
   * subscription second.
   *
   * A checkout verifies only when it `succeeded` (`confirmed` means the payment
   * is still processing). The subscription it created is then fetched and must
   * be `active` or `trialing`; a checkout with no subscription is a one-time
   * purchase and verifies through its paid, unrefunded order. Arriving at the
   * success URL proves nothing — this server-side lookup is the proof.
   *
   * @param subscriptionId - The Polar checkout session id or subscription id.
   * @returns The verified subscription, or `null` when the purchase does not exist, is unpaid, refunded, or no longer confers access.
   */
  async verifySubscription(subscriptionId: string): Promise<VerifiedSubscription | null> {
    try {
      const checkout = await getCheckoutSession(subscriptionId)

      if (checkout) {
        if (checkout.status !== 'succeeded') {
          logger.info(
            `Polar verification: checkout ${checkout.id} has not succeeded (status=${checkout.status}) — rejecting`,
          )
          return null
        }

        if (checkout.subscription_id) {
          const subscription = await getSubscription(checkout.subscription_id)
          if (!subscription) {
            logger.error(
              `Polar verification: checkout ${checkout.id} names subscription ${checkout.subscription_id}, which does not exist — rejecting`,
            )
            return null
          }
          return toVerifiedSubscription(subscription, checkout)
        }

        return await verifyCheckoutOrder(checkout)
      }

      // Not a checkout id. A bare subscription id can be a value the caller
      // merely learned, so `viaCheckoutSession` is false and the verify route
      // requires the stored customer to match.
      const subscription = await getSubscription(subscriptionId)
      if (!subscription) {
        logger.info('Polar verification: no checkout or subscription has that id — rejecting')
        return null
      }
      return toVerifiedSubscription(subscription)
    } catch (error) {
      // A missing POLAR_ACCESS_TOKEN is a DIFFERENT failure than "not
      // entitled" — rethrow so the resource handler's catch can surface the
      // actionable 503 instead of the generic 400 an unpaid purchase gets.
      if (isConfigNotConfiguredError(error)) {
        throw error
      }
      logger.error('Polar bondAdapter verifySubscription error:', error)
      return null
    }
  },

  /**
   * Authenticates and parses a Polar webhook request.
   *
   * The body is attacker-forgeable, so NOTHING in it is trusted until the
   * request passes Standard Webhooks verification against
   * `POLAR_WEBHOOK_SECRET`. The signature covers the raw request BYTES, so the
   * request must expose them as `rawBody` (or a string/Buffer `body`): a body
   * already parsed to an object cannot be verified and is rejected.
   *
   * Subscription events then re-fetch the subscription from Polar, so the
   * event reports its current state however late or out of order it arrives.
   *
   * @param req - The incoming request (`rawBody` or a string/Buffer `body`, and `headers`).
   * @returns The normalized webhook event, or `null` when the request cannot be authenticated, carries no usable event, or the subscription cannot be confirmed with Polar.
   */
  async handleWebhookEvent(req: unknown): Promise<WebhookEvent | null> {
    try {
      const request = (req ?? {}) as {
        body?: unknown
        rawBody?: unknown
        headers?: Record<string, string | string[] | undefined>
      }

      const rawBody = request.rawBody ?? request.body

      if (typeof rawBody !== 'string' && !Buffer.isBuffer(rawBody)) {
        logger.error(
          'Polar bondAdapter handleWebhookEvent: the raw request body is missing. Polar signs the exact bytes it ' +
            'sent, so the route must pass them as `req.rawBody` (a string or Buffer) — a parsed `req.body` cannot be verified.',
        )
        return null
      }

      if (!authenticateWebhook(rawBody, request.headers)) {
        return null
      }

      const body: unknown = JSON.parse(
        typeof rawBody === 'string' ? rawBody : rawBody.toString('utf8'),
      )

      return await parseWebhookEvent(body)
    } catch (error) {
      // Deliberately NOT rethrown, a missing secret included: the notification
      // route answers 200 to a thrown error and 400 to `null`, and only the
      // 400 makes Polar retry the delivery instead of dropping the event.
      logger.error('Polar bondAdapter handleWebhookEvent error:', error)
      return null
    }
  },

  /**
   * Changes a user's Polar subscription, or starts a checkout for a new one.
   *
   * 1. Looks up the user's Polar subscription via PaymentRecordService.
   * 2. `active` / `trialing` — moves it to the new product in place, charging
   *    the prorated difference immediately, then sets the seats or units when
   *    `quantity` is given. A subscription scheduled to cancel is un-canceled
   *    first: Polar refuses to change one, and choosing a plan means staying.
   * 3. `past_due`, `paused`, `trial_ended`, `incomplete` — refused. Changing
   *    the plan would grant it unpaid, and a second checkout would start a
   *    second subscription beside the unpaid one.
   * 4. None, or one that has ended — creates a hosted checkout session and
   *    returns its URL. The session returns the buyer to the APP's
   *    `/plan-updated` page (never the API host — see
   *    `resolveCheckoutRedirectUrls`) and carries the user id as
   *    `external_customer_id`, which is what binds the checkout to the account
   *    that may claim it.
   *
   * @param params - The update parameters.
   * @param params.userId - The molecule user ID to update the subscription for.
   * @param params.newProductId - The Polar PRODUCT id of the plan to switch to.
   * @param params.previousProductId - The Polar product id of the current plan (unused).
   * @param params.quantity - Seats (seat-based price) or units (unit-based price) to bill. Left alone when omitted. More than one of a product with neither price type is refused.
   * @returns `updated: true` with the new expiry when the subscription was changed in place, `checkoutUrl` when a checkout session was created, or `updated: false` alone when the change was refused or failed.
   */
  async updateSubscription(params: {
    userId: string
    newProductId: string
    previousProductId?: string
    quantity?: number
  }): Promise<SubscriptionUpdateResult> {
    try {
      const quantity = normalizeQuantity(params.quantity)

      // Polar has no generic quantity: only a seat-based or unit-based price
      // can be bought more than once. Billing ONE of a flat-priced product
      // when the app sold several is a silent undercharge, so that is refused
      // before anything is created or changed.
      let quantityField: 'seats' | 'units' | null = null
      if (quantity !== undefined && quantity > 1) {
        const product = await getProduct(params.newProductId)
        if (!product) {
          logger.error(
            `Polar updateSubscription: product ${params.newProductId} does not exist for this access token — refusing`,
          )
          return { updated: false }
        }
        quantityField = getQuantityField(product)
        if (!quantityField) {
          logger.error(
            `Polar updateSubscription: product ${params.newProductId} has no seat-based or unit-based price, so Polar cannot bill ${quantity} of it — refusing rather than billing one`,
          )
          return { updated: false }
        }
      }

      const records = get<PaymentRecordService>('paymentRecords')

      // Try to find an existing Polar subscription for this user.
      if (records) {
        const payment = await records.findByUserId(params.userId, POLAR_PROVIDER_NAME)
        const subscriptionId = readStoredId(payment?.data, 'subscriptionId')
        const subscription = subscriptionId ? await getSubscription(subscriptionId) : null

        if (subscription && !subscription.ended_at && !ENDED_STATUSES.has(subscription.status)) {
          if (subscription.status === 'active' || subscription.status === 'trialing') {
            return await changeSubscription(subscription, params.newProductId, quantity)
          }

          logger.warn(
            'Polar plan change refused: the subscription is not paid up. The customer can settle it in the Customer Portal.',
            { userId: params.userId, status: subscription.status },
          )
          return { updated: false }
        }
      }

      // No running subscription — create a hosted checkout session. Both
      // redirect URLs point at the APP origin: the session cookie is set for
      // the app's host, so a top-level return to a separate API host carries no
      // credentials and the authenticated verify route answers 401 (the buyer
      // pays and lands on an error page). The app's `/plan-updated` page
      // verifies with the checkout id from the query instead.
      const redirects = resolveCheckoutRedirectUrls({
        provider: POLAR_PROVIDER_NAME,
        sessionIdToken: POLAR_CHECKOUT_ID_PLACEHOLDER,
      })
      if (redirects.usingFallbackOrigin) {
        logger.warn(
          `Polar checkout: APP_ORIGIN/ORIGIN not set — falling back to ${redirects.appOrigin} for redirect URLs (fine in dev, wrong in production).`,
        )
      }

      const checkout = await createCheckoutSession({
        productId: params.newProductId,
        successUrl: redirects.successUrl,
        returnUrl: redirects.cancelUrl,
        // Binds the purchase to the buying account twice over: Polar creates or
        // reuses the customer with this external id, and `verifySubscription`
        // hands it back as `sessionUserId` so only that account can claim the
        // checkout. The metadata copy lands on the subscription and its orders.
        externalCustomerId: params.userId,
        metadata: { userId: params.userId },
        ...(quantityField === 'seats' ? { seats: quantity } : {}),
        ...(quantityField === 'units' ? { units: quantity } : {}),
      })

      if (checkout.url) {
        return { updated: false, checkoutUrl: checkout.url }
      }

      logger.error(`Polar updateSubscription: checkout ${checkout.id} came back without a url.`)
      return { updated: false }
    } catch (error) {
      // See the matching comment in verifySubscription: a missing token must
      // reach the caller as its real 503, not be flattened into the same
      // `{ updated: false }` a declined card returns.
      if (isConfigNotConfiguredError(error)) {
        throw error
      }
      logger.error('Polar bondAdapter updateSubscription error:', error)
      return { updated: false }
    }
  },

  /**
   * Cancels a user's Polar subscription.
   *
   * An `active` or `trialing` subscription is canceled AT PERIOD END: the
   * customer keeps what they paid for and can change their mind until then.
   * A subscription with no paid period left to keep (`past_due`, `paused`,
   * `trial_ended`, `incomplete`) is revoked immediately instead — Polar cannot
   * schedule those to end, and leaving one running would let a payment retry
   * charge a customer who asked to cancel.
   *
   * @param params - The cancellation parameters.
   * @param params.userId - The molecule user ID whose subscription should be canceled.
   * @returns `true` when the subscription is canceled, scheduled to cancel or already over; `false` when the user has no Polar subscription on record or Polar rejected the request.
   */
  async cancelSubscription(params: { userId: string }): Promise<boolean> {
    try {
      const records = get<PaymentRecordService>('paymentRecords')
      if (!records) return false

      const payment = await records.findByUserId(params.userId, POLAR_PROVIDER_NAME)
      const subscriptionId = readStoredId(payment?.data, 'subscriptionId')
      if (!subscriptionId) return false

      const subscription = await getSubscription(subscriptionId)
      if (!subscription) return false

      // Already over, or already scheduled to end: what the caller asked for
      // holds. Polar answers 403 to canceling either one again.
      if (subscription.ended_at || ENDED_STATUSES.has(subscription.status)) return true
      if (subscription.cancel_at_period_end === true) return true

      if (subscription.status === 'active' || subscription.status === 'trialing') {
        await polarUpdateSubscription(subscriptionId, { cancel_at_period_end: true })
        return true
      }

      await polarUpdateSubscription(subscriptionId, { revoke: true })
      return true
    } catch (error) {
      // See the matching comment in verifySubscription.
      if (isConfigNotConfiguredError(error)) {
        throw error
      }
      logger.error('Polar bondAdapter cancelSubscription error:', error)
      return false
    }
  },

  /**
   * Creates a pre-authenticated link to the user's Polar Customer Portal, where
   * they change payment method, plan and seats, download invoices, or cancel.
   * Resolves the user's Polar customer id from their payment record (stored at
   * verify time).
   *
   * @param params - The portal parameters.
   * @param params.userId - The molecule user ID to open the portal for.
   * @param params.returnUrl - Where the portal's back button leads. Defaults to the app's billing return URL.
   * @returns The portal session `{ id, url }`, or `null` when the user has no Polar customer on record or Polar rejects the request.
   */
  async createPortalSession(params: {
    userId: string
    returnUrl?: string
  }): Promise<{ id: string; url: string } | null> {
    try {
      const records = get<PaymentRecordService>('paymentRecords')
      if (!records) return null

      const payment = await records.findByUserId(params.userId, POLAR_PROVIDER_NAME)
      const customerId = readStoredId(payment?.data, 'customerId')
      if (!customerId) return null

      const session = await createCustomerSession({
        customerId,
        returnUrl: params.returnUrl || resolveBillingPortalReturnUrl(),
      })

      return { id: session.id, url: session.customer_portal_url }
    } catch (error) {
      // See the matching comment in verifySubscription.
      if (isConfigNotConfiguredError(error)) {
        throw error
      }
      logger.error('Polar bondAdapter createPortalSession error:', error)
      return null
    }
  },
}
