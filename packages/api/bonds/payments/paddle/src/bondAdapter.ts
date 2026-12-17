/**
 * Bond adapter for the Paddle payment provider.
 *
 * Wraps the Paddle REST functions into the standardized PaymentProvider
 * interface used by `@molecule/api-bond`.
 *
 * @module
 */

import { get, getLogger } from '@molecule/api-bond'
import {
  isConfigNotConfiguredError,
  type PaymentProvider,
  type PaymentRecordService,
  type SubscriptionUpdateResult,
  type VerifiedSubscription,
  type WebhookEvent,
} from '@molecule/api-payments'

import {
  cancelSubscription as paddleCancelSubscription,
  createPortalSession as paddleCreatePortalSession,
  createTransaction,
  getCurrentPeriodEnd,
  getPlanItem,
  getSettledTransaction,
  getSubscription,
  normalizeSubscription,
  PaddleApiError,
  removeScheduledChange,
  updateSubscription as paddleUpdateSubscription,
  willSubscriptionRenew,
} from './provider.js'
import type {
  PaddleItemRequest,
  PaddleProrationBillingMode,
  PaddleSubscription,
  PaddleWebhookBody,
} from './types.js'
import { authenticateWebhook, parseWebhookEvent, toSubscriptionEvent } from './webhook.js'

const logger = getLogger()

/** The name this provider is bonded and stored under. */
const PROVIDER_NAME = 'paddle'

/** A Paddle subscription id. */
const SUBSCRIPTION_ID_PATTERN = /^sub_[a-z\d]+$/

/** A Paddle transaction id. */
const TRANSACTION_ID_PATTERN = /^txn_[a-z\d]+$/

/** A Paddle customer id. */
const CUSTOMER_ID_PATTERN = /^ctm_[a-z\d]+$/

/** A Paddle price id. */
const PRICE_ID_PATTERN = /^pri_[a-z\d]+$/

/**
 * How long the webhook handler waits for Paddle when it re-reads a
 * subscription. Paddle expects a webhook to be answered within five seconds.
 */
const WEBHOOK_REFRESH_TIMEOUT_MS = 3_000

/**
 * Converts a millisecond timestamp to an ISO 8601 date string.
 * @param ms - Millisecond timestamp, or `undefined`.
 * @returns An ISO 8601 date string, or `undefined` if the input is missing or not a valid number.
 */
const toISOExpires = (ms: number | undefined): string | undefined => {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || Math.abs(ms) > 8.64e15) return undefined
  return new Date(ms).toISOString()
}

/**
 * Normalizes a requested quantity.
 * @param quantity - The quantity the caller asked for.
 * @returns A whole number of at least 1; 1 when the quantity is missing or not a number.
 */
const toQuantity = (quantity: number | undefined): number =>
  typeof quantity === 'number' && Number.isFinite(quantity) ? Math.max(1, Math.floor(quantity)) : 1

/**
 * Reads a Paddle identifier of a known kind.
 * @param value - The stored value.
 * @param pattern - The pattern the identifier must match.
 * @returns The identifier, or `undefined` when the value is not a string of that kind.
 */
const asId = (value: unknown, pattern: RegExp): string | undefined =>
  typeof value === 'string' && pattern.test(value) ? value : undefined

/** What a user's stored Paddle payment record says about them. */
interface StoredPayment {
  /** The user's Paddle subscription id (`sub_…`), when one is stored. */
  subscriptionId?: string
  /** The user's Paddle customer id (`ctm_…`), when one is stored. */
  customerId?: string
}

/**
 * Reads the Paddle ids stored for a user by the `paymentRecords` bond.
 *
 * The record is written by the resource layer after a successful verify, from
 * the `data` and `transactionId` {@link paymentProvider}'s `verifySubscription`
 * returns.
 *
 * @param userId - The molecule user id.
 * @returns The stored ids; empty when there is no record or no `paymentRecords` bond.
 */
const readStoredPayment = async (userId: string): Promise<StoredPayment> => {
  const records = get<PaymentRecordService>('paymentRecords')
  if (!records) return {}

  const payment = await records.findByUserId(userId, PROVIDER_NAME)
  if (!payment) return {}

  const data: Record<string, unknown> =
    typeof payment.data === 'object' && payment.data !== null ? { ...payment.data } : {}

  return {
    subscriptionId:
      asId(data.subscriptionId, SUBSCRIPTION_ID_PATTERN) ??
      asId(payment.transactionId, SUBSCRIPTION_ID_PATTERN),
    customerId: asId(data.customerId, CUSTOMER_ID_PATTERN),
  }
}

/**
 * Logs a failed adapter operation, adding the likely cause for the Paddle
 * statuses that have one.
 * @param operation - The adapter method that failed.
 * @param error - The error it failed with.
 */
const logFailure = (operation: string, error: unknown): void => {
  logger.error(`Paddle bondAdapter ${operation} error:`, error)

  if (!(error instanceof PaddleApiError)) return
  if (error.status === 401 || error.status === 403) {
    logger.warn(
      'Paddle rejected the API key. Check that PADDLE_API_KEY belongs to the environment being called (sandbox keys only work on the sandbox) and has the subscription, transaction and customer portal session permissions.',
    )
  } else if (error.status === 404) {
    logger.warn(
      'Paddle does not know this id. A payment record created in the other environment (sandbox or live) is the usual cause.',
    )
  }
}

/**
 * Re-schedules a cancellation that was removed to make room for a plan change
 * which then failed, so a customer who had canceled is not billed again.
 * @param subscriptionId - The Paddle subscription id.
 */
const restoreCancellation = async (subscriptionId: string): Promise<void> => {
  try {
    await paddleCancelSubscription(subscriptionId, 'next_billing_period')
  } catch (error) {
    logger.error(
      `Paddle: the plan change for ${subscriptionId} failed and its scheduled cancellation could not be restored — the subscription WILL renew. Cancel it in the Paddle dashboard.`,
      error,
    )
  }
}

/**
 * Changes the plan and/or quantity of a subscription that is `active` or
 * `trialing`.
 *
 * @param subscription - The subscription as Paddle currently has it.
 * @param subscriptionId - Its id.
 * @param params - The requested change.
 * @param params.userId - The molecule user id, for logs.
 * @param params.priceId - The Paddle price id (`pri_…`) of the new plan.
 * @param params.previousProductId - The price or product id of the plan being replaced, when known.
 * @param params.quantity - How many units of the new plan to bill.
 * @returns The update result. `updated: false` when Paddle's rules do not allow the change.
 */
const changePlan = async (
  subscription: PaddleSubscription,
  subscriptionId: string,
  params: { userId: string; priceId: string; previousProductId?: string; quantity: number },
): Promise<SubscriptionUpdateResult> => {
  const items = Array.isArray(subscription.items) ? subscription.items : []
  const planItem = getPlanItem(subscription, params.previousProductId)

  // Paddle REPLACES the subscription's items with the list it is sent, so every
  // item that should survive has to be in it.
  const nextItems: PaddleItemRequest[] = [{ price_id: params.priceId, quantity: params.quantity }]
  for (const item of items) {
    if (item === planItem) continue
    const priceId = item.price?.id
    if (!priceId) {
      // Leaving an item out removes it; without its price id it cannot be kept.
      logger.warn('Paddle plan change refused: a subscription item has no price id', {
        userId: params.userId,
      })
      return { updated: false }
    }
    if (priceId === params.priceId) continue
    nextItems.push({ price_id: priceId, quantity: toQuantity(item.quantity) })
  }

  const priceChanges = planItem?.price?.id !== params.priceId
  const itemsChange =
    priceChanges ||
    toQuantity(planItem?.quantity) !== params.quantity ||
    nextItems.length !== items.length

  // Paddle does not allow items to be added or removed during a trial, and a
  // change of price is a removal plus an addition.
  if (subscription.status === 'trialing' && priceChanges) {
    logger.warn('Paddle plan change refused: the plan cannot be changed during a trial', {
      userId: params.userId,
    })
    return { updated: false }
  }

  const scheduledAction = subscription.scheduled_change?.action
  if (subscription.scheduled_change && scheduledAction !== 'cancel') {
    logger.warn(
      `Paddle plan change refused: the subscription has a scheduled ${scheduledAction ?? 'change'} — remove it in Paddle first`,
      { userId: params.userId },
    )
    return { updated: false }
  }

  // Choosing a paid plan while a cancellation is scheduled means "keep my
  // subscription": Paddle rejects any item change until the scheduled change is
  // removed, and with unchanged items removing it is the whole request.
  let current = subscription
  const wasScheduledToCancel = scheduledAction === 'cancel'
  if (wasScheduledToCancel) {
    current = await removeScheduledChange(subscriptionId)
  }

  if (itemsChange) {
    // Bill (or credit) the difference NOW, and leave the subscription untouched
    // when that payment fails — otherwise an upgrade is granted before anything
    // is paid. A trial bills nothing, and Paddle requires `do_not_bill` there.
    const prorationBillingMode: PaddleProrationBillingMode =
      subscription.status === 'trialing' ? 'do_not_bill' : 'prorated_immediately'
    try {
      current = await paddleUpdateSubscription(subscriptionId, {
        items: nextItems,
        proration_billing_mode: prorationBillingMode,
        on_payment_failure: 'prevent_change',
      })
    } catch (error) {
      if (wasScheduledToCancel) await restoreCancellation(subscriptionId)
      throw error
    }
  }

  return {
    updated: true,
    subscription: {
      expiresAt: toISOExpires(getCurrentPeriodEnd(current)),
      autoRenews: willSubscriptionRenew(current),
    },
  }
}

/**
 * PaymentProvider-compatible adapter for Paddle.
 *
 * Implements `verifySubscription` (a `txn_…` id from a completed checkout, or
 * a `sub_…` id), `handleWebhookEvent` (signed `subscription.*` webhooks),
 * `updateSubscription` (change plan, or start a checkout), `cancelSubscription`
 * and `createPortalSession` from the PaymentProvider interface.
 */
export const paymentProvider: PaymentProvider = {
  providerName: PROVIDER_NAME,
  verifyFlow: 'subscription',
  notificationFlow: 'webhook',

  /**
   * Verifies a Paddle subscription and returns a normalized VerifiedSubscription.
   *
   * @param subscriptionId - A Paddle TRANSACTION id (`txn_…`) — what Paddle.js reports in `checkout.completed` and what a first purchase must be verified with — or a subscription id (`sub_…`). A transaction resolves to the subscription it created, and reports the user id the checkout was started for as `data.sessionUserId` so the resource layer can refuse anyone else. A bare `sub_…` id carries no such binding and is only accepted for a customer the user already owns.
   * @returns The verified subscription, or null when the id is not a Paddle id, the transaction has no subscription, or the subscription is not active or trialing.
   */
  async verifySubscription(subscriptionId: string): Promise<VerifiedSubscription | null> {
    try {
      const id = typeof subscriptionId === 'string' ? subscriptionId.trim() : ''
      let resolvedId: string
      let viaCheckoutSession = false
      let sessionUserId: string | null = null

      if (TRANSACTION_ID_PATTERN.test(id)) {
        // Paddle creates the subscription a moment after the payment, so a
        // verify fired from `checkout.completed` may have to wait for it.
        const transaction = await getSettledTransaction(id)
        if (!transaction.subscription_id) {
          logger.info(
            `Paddle verifySubscription: transaction ${id} has no subscription (status=${transaction.status ?? 'unknown'}) — rejecting`,
          )
          return null
        }
        resolvedId = transaction.subscription_id
        viaCheckoutSession = true
        // `updateSubscription` stamps the buying user on the transaction it
        // creates. A transaction that carries no user id binds to nobody and
        // the resource layer then refuses it (fail closed).
        const userId = transaction.custom_data?.userId
        sessionUserId = typeof userId === 'string' && userId ? userId : null
      } else if (SUBSCRIPTION_ID_PATTERN.test(id)) {
        resolvedId = id
      } else {
        logger.warn(
          'Paddle verifySubscription: expected a Paddle transaction id (txn_…) or subscription id (sub_…) — rejecting',
        )
        return null
      }

      const subscription = await getSubscription(resolvedId)
      const normalized = normalizeSubscription(subscription)

      // Gate the grant on subscription status: only an active/trialing
      // subscription confers entitlement. A past_due/paused/canceled
      // subscription must NOT re-grant the plan on demand.
      if (!normalized.isActive) {
        logger.info(
          `Paddle verifySubscription: subscription ${resolvedId} is not active (status=${normalized.status}) — rejecting`,
        )
        return null
      }

      // Defense in depth: also reject if the current period has already elapsed
      // (when known). An out-of-date period end is never a valid grant.
      if (normalized.currentPeriodEnd !== undefined && normalized.currentPeriodEnd <= Date.now()) {
        logger.info(
          `Paddle verifySubscription: subscription ${resolvedId} period has ended — rejecting`,
        )
        return null
      }

      // Apps register their plan catalogue with PRICE ids (what checkout is
      // started with), while a subscription item also names the parent PRODUCT
      // — surface both so plan resolution can match either.
      const price = getPlanItem(subscription)?.price
      const productId = price?.product_id ?? price?.id
      if (!productId) {
        logger.warn(
          `Paddle verifySubscription: subscription ${resolvedId} has no items — rejecting`,
        )
        return null
      }

      return {
        productId,
        priceId: price?.id,
        // The subscription id, for both kinds of input: it is what the resource
        // layer binds to ONE account, so two transactions of the same
        // subscription cannot grant two accounts.
        transactionId: resolvedId,
        expiresAt: toISOExpires(normalized.currentPeriodEnd),
        autoRenews: normalized.willRenew,
        data: {
          // Persisted by the resource layer as the payment record's customer
          // id, which is how the webhook path (`findByCustomerData`) finds this
          // user again.
          customerId: subscription.customer_id,
          subscriptionId: resolvedId,
          viaCheckoutSession,
          ...(viaCheckoutSession ? { sessionUserId } : {}),
        },
      }
    } catch (error) {
      // A missing PADDLE_API_KEY is a DIFFERENT failure than "no active
      // subscription" — rethrow so the resource handler's catch can surface the
      // actionable 503 instead of the generic 400 an invalid id gets.
      if (isConfigNotConfiguredError(error)) {
        throw error
      }
      logFailure('verifySubscription', error)
      return null
    }
  },

  /**
   * Authenticates and parses a Paddle webhook request.
   *
   * The raw body is attacker-forgeable, so NOTHING in it is trusted until the
   * `Paddle-Signature` header verifies. The HMAC is computed over the raw
   * request BYTES, so `req.rawBody` is used in preference to `req.body`; an app
   * that only ever exposes a parsed object cannot verify the signature and must
   * capture the raw body (`express.raw()`, or the `verify` hook of
   * `express.json()`).
   *
   * For `subscription.*` events the subscription is then RE-READ from the
   * Paddle API, and the event describes that current state. Paddle does not
   * deliver events in order and redelivers failed ones for days, so the payload
   * of a late event can describe a state the subscription has since left; when
   * the re-read fails, the signed payload is used as it is.
   *
   * @param req - The incoming request (body, optional rawBody, headers).
   * @returns The normalized webhook event, or null if the request cannot be authenticated or carries no usable event.
   */
  async handleWebhookEvent(req: unknown): Promise<WebhookEvent | null> {
    try {
      const request = (req ?? {}) as {
        body?: unknown
        rawBody?: string | Buffer
        headers?: Record<string, string | string[] | undefined>
      }

      const rawBody = request.rawBody ?? request.body

      if (rawBody === undefined || rawBody === null) {
        logger.error('Paddle bondAdapter handleWebhookEvent: missing request body.')
        return null
      }

      const hasRawBytes = typeof rawBody === 'string' || Buffer.isBuffer(rawBody)
      const bytes =
        typeof rawBody === 'string' || Buffer.isBuffer(rawBody) ? rawBody : JSON.stringify(rawBody)

      if (!authenticateWebhook(bytes, request.headers)) {
        if (!hasRawBytes) {
          // The HMAC covers the bytes Paddle sent. Re-serializing a parsed
          // object rarely reproduces them, so say so rather than leave a
          // correct secret looking wrong.
          logger.warn(
            'Paddle webhook: only a parsed body was available, so the signature was checked against re-serialized JSON. Expose the raw request body as req.rawBody.',
          )
        }
        return null
      }

      const body = (
        typeof rawBody === 'string'
          ? JSON.parse(rawBody)
          : Buffer.isBuffer(rawBody)
            ? JSON.parse(rawBody.toString('utf8'))
            : rawBody
      ) as PaddleWebhookBody

      const event = parseWebhookEvent(body)
      const eventSubscriptionId = asId(event?.subscription?.transactionId, SUBSCRIPTION_ID_PATTERN)
      if (!event || !eventSubscriptionId || typeof body.event_type !== 'string') {
        return event
      }

      try {
        const current = await getSubscription(eventSubscriptionId, {
          timeoutMs: WEBHOOK_REFRESH_TIMEOUT_MS,
        })
        return toSubscriptionEvent(body.event_type, current)
      } catch (error) {
        logger.warn(
          `Paddle webhook: could not re-read subscription ${eventSubscriptionId}; using the signed payload as sent.`,
          error,
        )
        return event
      }
    } catch (error) {
      logger.error('Paddle bondAdapter handleWebhookEvent error:', error)
      return null
    }
  },

  /**
   * Changes a user's Paddle plan, or starts a checkout for a new subscription.
   *
   * 1. Looks up the user's Paddle subscription via PaymentRecordService.
   * 2. An `active` or `trialing` subscription is changed in place: the price is
   *    swapped (other items are kept), the difference is billed immediately, and
   *    the change is abandoned if that payment fails. A scheduled cancellation is
   *    removed first — picking a paid plan means keeping the subscription.
   * 3. A `past_due` or `paused` subscription is refused: a plan change is a
   *    purchase and needs a subscription that is paid up.
   * 4. With no subscription, or a canceled one, a Paddle transaction is created
   *    and its checkout link returned. The transaction carries the user id as
   *    `custom_data.userId`, which is what later binds the purchase to the
   *    account that started it.
   *
   * @param params - The update parameters.
   * @param params.userId - The molecule user ID to update the subscription for.
   * @param params.newProductId - The Paddle PRICE id (`pri_…`) of the plan to switch to.
   * @param params.previousProductId - The price or product id of the current plan; picks which item to replace on a subscription with several.
   * @param params.quantity - How many units to bill (seats). Defaults to 1.
   * @returns `updated: true` when the existing subscription was changed, or `checkoutUrl` when a checkout was started.
   */
  async updateSubscription(params: {
    userId: string
    newProductId: string
    previousProductId?: string
    quantity?: number
  }): Promise<SubscriptionUpdateResult> {
    try {
      const priceId = typeof params.newProductId === 'string' ? params.newProductId.trim() : ''
      if (!PRICE_ID_PATTERN.test(priceId)) {
        logger.warn(
          `Paddle updateSubscription: "${priceId}" is not a Paddle price id. Register Paddle plans with their PRICE id (pri_…) as platformProductId — a product id (pro_…) cannot be checked out.`,
        )
        return { updated: false }
      }

      const quantity = toQuantity(params.quantity)
      const stored = await readStoredPayment(params.userId)

      if (stored.subscriptionId) {
        const subscription = await getSubscription(stored.subscriptionId)

        if (subscription.status === 'active' || subscription.status === 'trialing') {
          return await changePlan(subscription, stored.subscriptionId, {
            userId: params.userId,
            priceId,
            previousProductId: params.previousProductId,
            quantity,
          })
        }

        // A past-due or paused subscription has a payment outstanding or is
        // not being billed: changing its plan would hand over the paid plan
        // without a payment. Refused — and NOT sent to a second checkout, which
        // would start a second subscription beside the first. A subscription
        // that is over (canceled) falls through to a new checkout.
        if (subscription.status !== 'canceled') {
          logger.warn('Paddle plan change refused: the subscription is not paid up', {
            userId: params.userId,
            status: subscription.status,
          })
          return { updated: false }
        }
      }

      const transaction = await createTransaction({
        items: [{ price_id: priceId, quantity }],
        // Paddle copies custom data to the subscription this transaction
        // creates, and echoes it on the transaction `verifySubscription` reads.
        custom_data: { userId: params.userId },
        // Keep a returning customer on their existing Paddle customer: the
        // resource layer only accepts a subscription whose customer matches the
        // one it already stored for the user.
        ...(stored.customerId ? { customer_id: stored.customerId } : {}),
      })

      const checkoutUrl = transaction.checkout?.url
      if (transaction.id && checkoutUrl) {
        return { updated: false, checkoutUrl }
      }

      logger.warn(
        'Paddle updateSubscription: the transaction has no checkout URL. Set a default payment link in Paddle → Checkout → Checkout settings.',
      )
      return { updated: false }
    } catch (error) {
      // See the matching comment in verifySubscription: a missing secret must
      // reach the caller as its real 503, not be flattened into the same
      // `{ updated: false }` a declined payment returns.
      if (isConfigNotConfiguredError(error)) {
        throw error
      }
      logFailure('updateSubscription', error)
      return { updated: false }
    }
  },

  /**
   * Cancels a user's Paddle subscription at the end of the period they have
   * paid for. A paused subscription is canceled immediately, because Paddle
   * allows nothing else.
   *
   * @param params - The cancellation parameters.
   * @param params.userId - The molecule user ID whose subscription should be canceled.
   * @returns `true` when the subscription is canceled or scheduled to cancel (including when it already was), `false` when the user has no Paddle subscription or Paddle refused.
   */
  async cancelSubscription(params: { userId: string }): Promise<boolean> {
    try {
      const stored = await readStoredPayment(params.userId)
      if (!stored.subscriptionId) return false

      const subscription = await getSubscription(stored.subscriptionId)

      // Paddle rejects a second cancellation, so answer for it here.
      if (subscription.status === 'canceled') return true
      if (subscription.scheduled_change?.action === 'cancel') return true

      const updated = await paddleCancelSubscription(
        stored.subscriptionId,
        subscription.status === 'paused' ? 'immediately' : 'next_billing_period',
      )

      return updated.status === 'canceled' || updated.scheduled_change?.action === 'cancel'
    } catch (error) {
      // See the matching comment in verifySubscription.
      if (isConfigNotConfiguredError(error)) {
        throw error
      }
      logFailure('cancelSubscription', error)
      return false
    }
  },

  /**
   * Creates a Paddle customer portal session for the user so they can manage
   * payment methods, cancel, and download invoices in Paddle's hosted portal.
   * Resolves the user's Paddle customer ID from their payment record (stored at
   * verify time).
   *
   * @param params - The portal parameters.
   * @param params.userId - The molecule user ID to open the portal for.
   * @param params.returnUrl - Ignored: Paddle's customer portal has no return URL.
   * @returns The portal session `{ id, url }`, or `null` when the user has no Paddle customer record or Paddle rejects the request.
   */
  async createPortalSession(params: {
    userId: string
    returnUrl?: string
  }): Promise<{ id: string; url: string } | null> {
    try {
      const stored = await readStoredPayment(params.userId)
      if (!stored.customerId) return null

      const session = await paddleCreatePortalSession(stored.customerId)
      const url = session.urls?.general?.overview
      if (!session.id || !url) return null

      return { id: session.id, url }
    } catch (error) {
      if (isConfigNotConfiguredError(error)) {
        throw error
      }
      logFailure('createPortalSession', error)
      return null
    }
  },
}
