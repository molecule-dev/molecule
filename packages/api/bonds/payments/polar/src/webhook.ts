/**
 * Polar webhook authentication and parsing.
 *
 * @remarks
 * A `subscription.*` payload is treated as a NOTIFICATION, not as the truth.
 * Polar does not guarantee delivery order and redelivers an event with its
 * original payload, so the subscription inside a validly signed request can be
 * older than what the app already acted on — a stale `active` arriving after a
 * revocation would grant the plan back. {@link parseWebhookEvent} therefore
 * re-fetches the subscription and reports its CURRENT state.
 *
 * @see https://polar.sh/docs/integrate/webhooks/delivery
 *
 * @module
 */

import { getLogger } from '@molecule/api-bond'
import type { WebhookEvent } from '@molecule/api-payments'
import { configNotConfiguredError } from '@molecule/api-secrets'

import {
  getSubscription,
  getSubscriptionExpiresAt,
  getSubscriptionPriceId,
  isPolarOrder,
  isSubscriptionActive,
  normalizeSubscriptionStatus,
  willSubscriptionRenew,
} from './provider.js'
import {
  POLAR_WEBHOOK_ID_HEADER,
  POLAR_WEBHOOK_SIGNATURE_HEADER,
  POLAR_WEBHOOK_TIMESTAMP_HEADER,
  verifyWebhookSignature,
} from './signature.js'
import type { PolarSubscription } from './types.js'

const logger = getLogger()

/**
 * Whether a value is a non-null, non-array object (a JSON object on the wire).
 *
 * @param value - The value to check.
 * @returns `true` for a plain object.
 */
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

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
 * Authenticates an incoming Polar webhook.
 *
 * FAILS CLOSED. Every Polar delivery is signed, so there is no unsigned mode:
 * with `POLAR_WEBHOOK_SECRET` unset the endpoint is a URL anyone can POST a
 * plan grant to, and this throws a tagged config-not-configured error rather
 * than accepting it.
 *
 * @param rawBody - The raw request body EXACTLY as received (the signature covers these bytes).
 * @param headers - The request headers.
 * @param now - Current time in milliseconds since the epoch; injectable for tests.
 * @returns `true` when the three Standard Webhooks headers are present, the signature is authentic and the timestamp is inside the replay window.
 * @throws {Error} A tagged config-not-configured error when `POLAR_WEBHOOK_SECRET` is unset.
 */
export const authenticateWebhook = (
  rawBody: string | Buffer,
  headers: Record<string, string | string[] | undefined> | undefined,
  now: number = Date.now(),
): boolean => {
  const secret = process.env.POLAR_WEBHOOK_SECRET?.trim()
  if (!secret) {
    throw configNotConfiguredError('POLAR_WEBHOOK_SECRET', 'Polar webhook verification')
  }

  const id = readHeader(headers, POLAR_WEBHOOK_ID_HEADER)
  const timestamp = readHeader(headers, POLAR_WEBHOOK_TIMESTAMP_HEADER)
  const signature = readHeader(headers, POLAR_WEBHOOK_SIGNATURE_HEADER)

  if (!id || !timestamp || !signature) {
    logger.warn(
      `Polar webhook: the request is missing ${POLAR_WEBHOOK_ID_HEADER}, ${POLAR_WEBHOOK_TIMESTAMP_HEADER} or ${POLAR_WEBHOOK_SIGNATURE_HEADER} — rejecting`,
    )
    return false
  }

  if (!verifyWebhookSignature({ rawBody, id, timestamp, signature, secret, now })) {
    logger.warn(
      'Polar webhook: the signature failed verification or the timestamp is outside the replay window — rejecting',
    )
    return false
  }

  return true
}

/**
 * Maps a Polar subscription event to the simplified event vocabulary
 * `handlePaymentNotification` (in `@molecule/api-resource-user`) acts on.
 *
 * Only `canceled`, `expired`, `refund` and `revoked` REVOKE the plan there. The
 * type is decided by the subscription's STATE, with the event name only
 * choosing between labels for the same state — so the result is the same
 * whichever events the endpoint subscribes to, and in whatever order they
 * arrive:
 *
 * - ended (`canceled`, `unpaid`) → `revoked` on `subscription.revoked`, else `canceled`
 * - `incomplete_expired`, `trial_ended` → `expired`
 * - `past_due` → `billing_issue`, `paused` → `paused`
 * - `incomplete` → `created` on `subscription.created`, else `pending`
 * - `active` / `trialing` and scheduled to end → `unsubscribed`: the customer
 *   keeps what they paid for until the period ends, so this must NOT revoke
 * - `active` / `trialing` otherwise → `created` on `subscription.created`, else `renewed`
 *
 * @param eventType - The Polar event type, e.g. `subscription.canceled`.
 * @param subscription - The subscription's current state.
 * @returns The simplified event type; a status this bond does not know falls through to the raw event type.
 */
export const mapSubscriptionEventType = (
  eventType: string,
  subscription: PolarSubscription,
): string => {
  switch (normalizeSubscriptionStatus(subscription.status)) {
    case 'canceled':
      return eventType === 'subscription.revoked' ? 'revoked' : 'canceled'
    case 'expired':
      return 'expired'
    case 'past_due':
      return 'billing_issue'
    case 'paused':
      return 'paused'
    case 'pending':
      return eventType === 'subscription.created' ? 'created' : 'pending'
    case 'active':
    case 'trialing':
      if (!willSubscriptionRenew(subscription)) return 'unsubscribed'
      return eventType === 'subscription.created' ? 'created' : 'renewed'
    default:
      return eventType
  }
}

/**
 * Builds the normalized subscription fields of a `WebhookEvent` from a Polar
 * subscription.
 *
 * @param subscription - The subscription's current state.
 * @param now - Current time in milliseconds since the epoch; injectable for tests.
 * @returns The fields `handlePaymentNotification` reads: who (`customerId`), what (`productId`, `priceId`), until when (`expiresAt`) and whether it entitles (`status`, `isActive`).
 */
export const toWebhookSubscription = (
  subscription: PolarSubscription,
  now: number = Date.now(),
): NonNullable<WebhookEvent['subscription']> => ({
  // The Polar customer id is what `verifySubscription` stores as the payment
  // record's `data.customerId`, and what `findByCustomerData` finds the user by.
  customerId: subscription.customer_id,
  transactionId: subscription.id,
  productId: subscription.product_id,
  priceId: getSubscriptionPriceId(subscription),
  expiresAt: getSubscriptionExpiresAt(subscription),
  autoRenews: willSubscriptionRenew(subscription),
  status: normalizeSubscriptionStatus(subscription.status),
  isActive: isSubscriptionActive(subscription, now),
})

/**
 * Parses an AUTHENTICATED Polar webhook body into a normalized `WebhookEvent`.
 *
 * Call {@link authenticateWebhook} first — this function performs no
 * authentication of its own, because the signature covers the raw bytes and
 * this receives the parsed object.
 *
 * - `subscription.*` — the subscription is RE-FETCHED from Polar and the event
 *   reports its current state (see the module remarks). The payload supplies
 *   only the subscription id.
 * - `order.refunded` for a fully refunded ONE-TIME purchase → `refund`, which
 *   revokes. A refund of a subscription's order does not end the subscription
 *   in Polar, and a partial refund ends nothing, so neither revokes here.
 * - anything else → the raw event type with no subscription attached, so the
 *   notification handler neither grants nor revokes.
 *
 * @param body - The parsed webhook body (`{ type, timestamp, data }`).
 * @param now - Current time in milliseconds since the epoch; injectable for tests.
 * @returns The normalized event, or `null` when the body carries no event type, a subscription event carries no subscription id, or Polar has no such subscription for this access token.
 * @throws {Error} A tagged config-not-configured error when `POLAR_ACCESS_TOKEN` is unset.
 * @throws {PolarApiError} When the subscription cannot be re-fetched.
 */
export const parseWebhookEvent = async (
  body: unknown,
  now: number = Date.now(),
): Promise<WebhookEvent | null> => {
  if (!isRecord(body) || typeof body.type !== 'string' || !body.type) {
    logger.warn('Polar webhook: the body carried no event type — rejecting')
    return null
  }

  const eventType = body.type
  const data = body.data

  if (eventType.startsWith('subscription.')) {
    const subscriptionId = isRecord(data) && typeof data.id === 'string' ? data.id : ''
    if (!subscriptionId) {
      logger.warn(`Polar webhook: ${eventType} carried no subscription id — rejecting`)
      return null
    }

    const subscription = await getSubscription(subscriptionId)
    if (!subscription) {
      // The signature was valid, so the event is real — but this token cannot
      // see the subscription it is about. Answering "handled" would lose the
      // event silently; rejecting makes Polar retry and, if it keeps failing,
      // disable the endpoint and email the organization.
      logger.error(
        `Polar webhook: ${eventType} names subscription ${subscriptionId}, which POLAR_ACCESS_TOKEN cannot read. ` +
          'The token and the webhook endpoint must belong to the same organization and environment — rejecting',
      )
      return null
    }

    return {
      type: mapSubscriptionEventType(eventType, subscription),
      subscription: toWebhookSubscription(subscription, now),
    }
  }

  if (
    eventType === 'order.refunded' &&
    isPolarOrder(data) &&
    data.status === 'refunded' &&
    !data.subscription_id
  ) {
    return {
      type: 'refund',
      subscription: {
        customerId: data.customer_id,
        transactionId: data.id,
        productId: data.product_id ?? undefined,
        autoRenews: false,
        status: 'canceled',
        isActive: false,
      },
    }
  }

  // Checkouts, customers, benefits, other order events: reported, with no
  // subscription attached, so nothing is granted or revoked on them.
  return { type: eventType }
}
