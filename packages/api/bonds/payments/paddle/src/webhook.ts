/**
 * Paddle webhook authentication and parsing.
 *
 * @see https://developer.paddle.com/webhooks/overview
 *
 * @module
 */

import { getLogger } from '@molecule/api-bond'
import { isActiveStatus, type WebhookEvent } from '@molecule/api-payments'
import { configNotConfiguredError } from '@molecule/api-secrets'

import {
  getCurrentPeriodEnd,
  getPlanItem,
  normalizeSubscriptionStatus,
  willSubscriptionRenew,
} from './provider.js'
import {
  DEFAULT_SIGNATURE_TOLERANCE_SECONDS,
  PADDLE_SIGNATURE_HEADER,
  verifyWebhookSignature,
} from './signature.js'
import type { PaddleSubscription, PaddleWebhookBody } from './types.js'

const logger = getLogger()

/** The prefix every Paddle subscription event type starts with. */
const SUBSCRIPTION_EVENT_PREFIX = 'subscription.'

/**
 * Maps a Paddle subscription event type to the simplified event vocabulary
 * `handlePaymentNotification` (in `@molecule/api-resource-user`) acts on, so the
 * handler never needs Paddle-specific knowledge.
 *
 * Only `canceled`, `expired`, `refund` and `revoked` REVOKE the plan there.
 * Used on its own only when the subscription's status is unknown — see
 * {@link mapEventType}.
 *
 * @see https://developer.paddle.com/webhooks/overview
 */
const EVENT_TYPE_MAP: Record<string, string> = {
  'subscription.created': 'created',
  'subscription.imported': 'created',
  'subscription.trialing': 'created',
  'subscription.activated': 'renewed',
  'subscription.updated': 'renewed',
  'subscription.resumed': 'renewed',
  'subscription.canceled': 'canceled',
  'subscription.paused': 'paused',
  'subscription.past_due': 'billing_issue',
}

/**
 * Maps a Paddle event to the simplified vocabulary.
 *
 * The subscription's STATUS decides, not the event name. Paddle reports every
 * change — renewals, plan changes, a scheduled cancellation, and the status
 * changes themselves — as `subscription.updated`, and it does not guarantee
 * delivery order, so an event name is a weak signal of where the subscription
 * stands now. A `canceled` status therefore always maps to the revoking
 * `canceled` type, and an `active` or `trialing` one never does. A cancellation
 * that is only SCHEDULED leaves the status `active`, so it maps to `renewed`
 * and the customer keeps the period they paid for.
 *
 * @param eventType - The Paddle `event_type`, e.g. `subscription.updated`.
 * @param status - The Paddle status of the subscription the event is about, when known.
 * @returns The simplified event type. Events that are not about a subscription (`transaction.*`, `adjustment.*`, `customer.*`, …) are returned unchanged.
 */
export const mapEventType = (eventType: string, status?: string): string => {
  if (!eventType.startsWith(SUBSCRIPTION_EVENT_PREFIX)) return eventType

  switch (status) {
    case 'canceled':
      return 'canceled'
    case 'paused':
      return 'paused'
    case 'past_due':
      return 'billing_issue'
    case 'active':
    case 'trialing':
      return EVENT_TYPE_MAP[eventType] === 'created' ? 'created' : 'renewed'
    default:
      return EVENT_TYPE_MAP[eventType] ?? eventType
  }
}

/**
 * Reads a header case-insensitively from a request's header map.
 *
 * @param headers - The request headers.
 * @param name - The lower-case header name to read.
 * @returns The header value, or `undefined` when absent. Repeated headers yield the first value.
 */
export const readHeader = (
  headers: Record<string, string | string[] | undefined> | undefined,
  name: string,
): string | undefined => {
  if (!headers) return undefined
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== name) continue
    return Array.isArray(value) ? value[0] : value
  }
  return undefined
}

/**
 * Resolves the replay window from `PADDLE_WEBHOOK_TOLERANCE_SECONDS`.
 * @returns The configured number of seconds when it is a positive number, otherwise the default.
 */
const resolveToleranceSeconds = (): number => {
  const raw = process.env.PADDLE_WEBHOOK_TOLERANCE_SECONDS?.trim()
  const tolerance = raw ? Number(raw) : Number.NaN
  return Number.isFinite(tolerance) && tolerance > 0
    ? tolerance
    : DEFAULT_SIGNATURE_TOLERANCE_SECONDS
}

/**
 * Authenticates an incoming Paddle webhook.
 *
 * FAILS CLOSED. Without `PADDLE_WEBHOOK_SECRET` the webhook endpoint is a URL
 * anyone can POST a plan grant to, so this throws a tagged
 * config-not-configured error rather than accepting the request.
 *
 * The replay window defaults to 300 seconds and can be changed with
 * `PADDLE_WEBHOOK_TOLERANCE_SECONDS`.
 *
 * @param rawBody - The raw request body EXACTLY as received (needed for the HMAC digest).
 * @param headers - The request headers.
 * @param now - Current time in milliseconds since the epoch; injectable for tests.
 * @returns `true` when the `Paddle-Signature` header is authentic and inside the replay window.
 * @throws {Error} A tagged config-not-configured error when `PADDLE_WEBHOOK_SECRET` is unset.
 */
export const authenticateWebhook = (
  rawBody: string | Buffer,
  headers: Record<string, string | string[] | undefined> | undefined,
  now: number = Date.now(),
): boolean => {
  const secret = process.env.PADDLE_WEBHOOK_SECRET?.trim()
  if (!secret) {
    throw configNotConfiguredError('PADDLE_WEBHOOK_SECRET', 'Paddle webhook verification')
  }

  const header = readHeader(headers, PADDLE_SIGNATURE_HEADER)
  if (!header) {
    logger.warn(
      `Paddle webhook: the request carried no ${PADDLE_SIGNATURE_HEADER} header — rejecting`,
    )
    return false
  }

  if (!verifyWebhookSignature(rawBody, header, secret, resolveToleranceSeconds(), now)) {
    logger.warn(
      'Paddle webhook: signature failed verification — rejecting. Check that PADDLE_WEBHOOK_SECRET is the secret key of THIS notification destination (sandbox and live have different ones) and that the route passes the raw request body.',
    )
    return false
  }

  return true
}

/**
 * Reads a string property.
 * @param value - The property value.
 * @returns The string, or `undefined` for any other type or an empty string.
 */
const asString = (value: unknown): string | undefined =>
  typeof value === 'string' && value ? value : undefined

/**
 * Narrows a webhook's `data` to a subscription entity.
 * @param data - The `data` of a `subscription.*` event.
 * @returns The subscription, or `undefined` when `data` is not a JSON object.
 */
const toSubscription = (data: unknown): PaddleSubscription | undefined =>
  typeof data === 'object' && data !== null && !Array.isArray(data)
    ? (data as PaddleSubscription)
    : undefined

/**
 * Builds the normalized webhook event for a subscription.
 *
 * The `subscription` may be the entity from the webhook payload or a fresher
 * copy read from the API — the event describes whichever one it is given.
 *
 * @param eventType - The Paddle `event_type`, e.g. `subscription.updated`.
 * @param subscription - The Paddle subscription the event is about.
 * @returns The normalized event. `customerId` is the Paddle customer id (`ctm_…`), `transactionId` the subscription id (`sub_…`), `productId` the plan item's product id (`pro_…`) and `priceId` its price id (`pri_…`).
 */
export const toSubscriptionEvent = (
  eventType: string,
  subscription: PaddleSubscription,
): WebhookEvent => {
  const status = normalizeSubscriptionStatus(subscription.status)
  const price = getPlanItem(subscription)?.price
  const periodEnd = getCurrentPeriodEnd(subscription)

  return {
    type: mapEventType(eventType, subscription.status),
    subscription: {
      // The payment record written at verify time stores this same customer
      // id, which is how `PaymentRecordService.findByCustomerData` finds the
      // user a webhook is about.
      customerId: asString(subscription.customer_id),
      transactionId: asString(subscription.id),
      // Apps register their catalogue with PRICE ids (what checkout is started
      // with), and the notification handler tries `productId` then `priceId`.
      productId: asString(price?.product_id),
      priceId: asString(price?.id),
      expiresAt: periodEnd !== undefined ? new Date(periodEnd).toISOString() : undefined,
      autoRenews: willSubscriptionRenew(subscription),
      status,
      isActive: isActiveStatus(status),
    },
  }
}

/**
 * Parses an AUTHENTICATED Paddle webhook body into a normalized `WebhookEvent`.
 *
 * Call {@link authenticateWebhook} first — this function performs no
 * authentication of its own, because the signature covers the raw bytes and
 * this receives the parsed object.
 *
 * Only `subscription.*` events carry a subscription in the result. Every other
 * event (`transaction.*`, `adjustment.*` refunds and chargebacks, `customer.*`,
 * …) is reported by type alone, so the notification handler neither grants nor
 * revokes on it: a customer's entitlement follows their subscription's status,
 * which Paddle reports in its own `subscription.*` event.
 *
 * @param body - The parsed webhook body (`{ event_id, event_type, occurred_at, notification_id, data }`).
 * @returns The normalized event, or `null` when the body carries no `event_type`.
 */
export const parseWebhookEvent = (body: PaddleWebhookBody | undefined): WebhookEvent | null => {
  const eventType = asString(body?.event_type)
  if (!eventType) {
    logger.warn('Paddle webhook: body carried no event_type — rejecting')
    return null
  }

  if (!eventType.startsWith(SUBSCRIPTION_EVENT_PREFIX)) {
    return { type: eventType }
  }

  const subscription = toSubscription(body?.data)
  if (!subscription) {
    // Signed by Paddle but unusable. Acknowledge it — answering with an error
    // would only make Paddle redeliver the same body for days.
    logger.warn(`Paddle webhook: ${eventType} carried no subscription data — ignoring`)
    return { type: eventType }
  }

  return toSubscriptionEvent(eventType, subscription)
}
