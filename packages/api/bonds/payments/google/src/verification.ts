/**
 * Google Play purchase verification functions.
 *
 * @module
 */

import type { androidpublisher_v3 } from '@googleapis/androidpublisher'

import { getLogger } from '@molecule/api-bond'
const logger = getLogger()
import type { NormalizedSubscription, SubscriptionStatus } from '@molecule/api-payments'
import { configNotConfiguredError } from '@molecule/api-secrets'

import { getPublisher } from './auth.js'

/**
 * Returns the Google Play package name from env, throwing a tagged
 * config-not-configured error if not set.
 * @returns The GOOGLE_PLAY_PACKAGE_NAME value.
 * @throws {Error} A tagged config-not-configured error (`statusCode: 503`,
 *   `errorKey: 'config.notConfigured'`) — see `isConfigNotConfiguredError` in
 *   `@molecule/api-payments`.
 */
function requirePackageName(): string {
  const name = process.env.GOOGLE_PLAY_PACKAGE_NAME
  if (!name) {
    throw configNotConfiguredError('GOOGLE_PLAY_PACKAGE_NAME', 'payments')
  }
  return name
}

/**
 * Verifies a Google Play subscription purchase via the Android Publisher API v3
 * (`purchases.subscriptionsv2.get`, returning a `SubscriptionPurchaseV2`).
 * @param productId - The Google Play subscription product ID (used for context; the token is the lookup key).
 * @param purchaseToken - The purchase token received from the Google Play client.
 * @returns The raw `SubscriptionPurchaseV2` data from Google.
 * @throws {Error} When credentials are missing/invalid or the Google API call fails (logged, then re-thrown — it does NOT return `null` on error).
 */
export const verifySubscription = async (
  productId: string,
  purchaseToken: string,
): Promise<androidpublisher_v3.Schema$SubscriptionPurchaseV2 | null> => {
  try {
    const publisher = getPublisher()
    const response = await publisher.purchases.subscriptionsv2.get({
      packageName: requirePackageName(),
      token: purchaseToken,
    })

    return response.data
  } catch (error) {
    logger.error('Error verifying Google Play subscription.')
    throw error
  }
}

/**
 * Verifies a Google Play one-time (non-subscription) product purchase.
 * @param productId - The Google Play product ID for the one-time purchase.
 * @param purchaseToken - The purchase token received from the Google Play client.
 * @returns The raw `ProductPurchase` data from Google.
 * @throws {Error} When credentials are missing/invalid or the Google API call fails (logged, then re-thrown — it does NOT return `null` on error).
 */
export const verifyProduct = async (
  productId: string,
  purchaseToken: string,
): Promise<androidpublisher_v3.Schema$ProductPurchase | null> => {
  try {
    const publisher = getPublisher()
    const response = await publisher.purchases.products.get({
      packageName: requirePackageName(),
      productId,
      token: purchaseToken,
    })

    return response.data
  } catch (error) {
    logger.error('Error verifying Google Play product purchase.')
    throw error
  }
}

/**
 * Acknowledges a Google Play subscription purchase. Required by Google to confirm
 * that the server has processed the purchase; unacknowledged purchases are refunded after 3 days.
 * @param productId - The Google Play subscription ID used as `subscriptionId` in the API call.
 * @param purchaseToken - The purchase token received from the Google Play client.
 */
export const acknowledgeSubscription = async (
  productId: string,
  purchaseToken: string,
): Promise<void> => {
  try {
    const publisher = getPublisher()
    await publisher.purchases.subscriptions.acknowledge({
      packageName: requirePackageName(),
      subscriptionId: productId,
      token: purchaseToken,
    })
  } catch (error) {
    logger.error('Error acknowledging Google Play subscription.')
    throw error
  }
}

/**
 * Acknowledges a Google Play one-time product purchase. Required by Google to confirm
 * that the server has processed the purchase; unacknowledged purchases are refunded after 3 days.
 * @param productId - The Google Play product ID for the one-time purchase.
 * @param purchaseToken - The purchase token received from the Google Play client.
 */
export const acknowledgeProduct = async (
  productId: string,
  purchaseToken: string,
): Promise<void> => {
  try {
    const publisher = getPublisher()
    await publisher.purchases.products.acknowledge({
      packageName: requirePackageName(),
      productId,
      token: purchaseToken,
    })
  } catch (error) {
    logger.error('Error acknowledging Google Play product purchase.')
    throw error
  }
}

/**
 * Checks whether a Google Play subscription is currently active by comparing its
 * `subscriptionState` against `SUBSCRIPTION_STATE_ACTIVE` and `SUBSCRIPTION_STATE_IN_GRACE_PERIOD`.
 * @param subscription - The Google Play `SubscriptionPurchaseV2` object, or `null`.
 * @returns `true` if the subscription state is active or in a grace period.
 */
export const isSubscriptionActive = (
  subscription: androidpublisher_v3.Schema$SubscriptionPurchaseV2 | null,
): boolean => {
  if (!subscription) return false

  // Check the subscription state
  const activeStates = ['SUBSCRIPTION_STATE_ACTIVE', 'SUBSCRIPTION_STATE_IN_GRACE_PERIOD']

  return activeStates.includes(subscription.subscriptionState || '')
}

/**
 * Normalizes a Google Play `SubscriptionPurchaseV2` to the provider-agnostic `NormalizedSubscription` interface.
 * Maps Google's `subscriptionState` enum to standard status values and extracts period and renewal information for the requested product.
 * @param subscription - The raw Google Play subscription purchase object.
 * @param productId - The product ID to include in the normalized result (not present in the subscription data itself).
 * @returns A `NormalizedSubscription` with provider set to `'google'` and dates converted to millisecond timestamps.
 */
export const normalizeSubscription = (
  subscription: androidpublisher_v3.Schema$SubscriptionPurchaseV2,
  productId: string,
): NormalizedSubscription => {
  const stateMap: Record<string, SubscriptionStatus> = {
    SUBSCRIPTION_STATE_PENDING: 'pending',
    SUBSCRIPTION_STATE_ACTIVE: 'active',
    SUBSCRIPTION_STATE_PAUSED: 'paused',
    SUBSCRIPTION_STATE_IN_GRACE_PERIOD: 'active',
    SUBSCRIPTION_STATE_ON_HOLD: 'past_due',
    SUBSCRIPTION_STATE_CANCELED: 'canceled',
    SUBSCRIPTION_STATE_EXPIRED: 'expired',
  }

  const lineItem = subscription.lineItems?.find((item) => item.productId === productId)
  const expiryTime = lineItem?.expiryTime ? new Date(lineItem.expiryTime).getTime() : undefined

  return {
    provider: 'google',
    // The subscription-level `latestOrderId` is deprecated (and gone from the client's types):
    // each line item carries the latest successful order of its own item.
    subscriptionId: lineItem?.latestSuccessfulOrderId || '',
    productId,
    status: stateMap[subscription.subscriptionState || ''] || 'unknown',
    isActive: isSubscriptionActive(subscription),
    currentPeriodStart: subscription.startTime
      ? new Date(subscription.startTime).getTime()
      : undefined,
    currentPeriodEnd: expiryTime,
    willRenew: lineItem?.autoRenewingPlan?.autoRenewEnabled || false,
    canceledAt: subscription.canceledStateContext?.userInitiatedCancellation?.cancelTime
      ? new Date(subscription.canceledStateContext.userInitiatedCancellation.cancelTime).getTime()
      : undefined,
    rawData: subscription,
  }
}
