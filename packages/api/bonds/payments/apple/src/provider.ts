/**
 * Apple In-App Purchase provider implementation.
 *
 * Handles verification of Apple App Store receipts for in-app purchases and subscriptions.
 *
 * @see https://developer.apple.com/documentation/storekit/in-app_purchase
 *
 * @remarks
 * **Sandbox receipts are rejected by default (fail-closed).** Accepting an Apple
 * sandbox* receipt grants a real entitlement, so it is a money-affecting
 * decision. Sandbox receipts are freely obtainable by any Apple sandbox tester,
 * so a production deploy that accepts them lets an authenticated user claim the
 * premium plan without paying. Acceptance is therefore gated on an explicit,
 * default-`false` flag — `APPLE_ALLOW_SANDBOX_RECEIPTS=true` (read via
 * `@molecule/api-config`) — NOT on `NODE_ENV`. Gating on `NODE_ENV` failed open
 * whenever a deploy forgot to set it (the scaffold ships `NODE_ENV=development`),
 * mirroring why `PAYMENT_NOTIFICATION_REQUIRE_SECRET` defaults to secure-ON.
 * Enable the flag only for local/CI sandbox testing.
 *
 * @module
 */

import { getLogger } from '@molecule/api-bond'
import { post } from '@molecule/api-http'
const logger = getLogger()
// Side-effect import: registers this bond's secret definitions so the
// runtime registry is populated even when provider.js is imported directly
// (not through the package barrel).
import './secrets.js'

import type { NormalizedSubscription } from '@molecule/api-payments'
import { configNotConfiguredError } from '@molecule/api-secrets'

import { appleSetting } from './settings.js'
import type { InAppPurchase, PendingRenewal, VerifyReceiptResponse } from './types.js'

/** Apple's production and sandbox receipt verification endpoint URLs. */
const VERIFY_RECEIPT_URL = {
  production: 'https://buy.itunes.apple.com/verifyReceipt',
  sandbox: 'https://sandbox.itunes.apple.com/verifyReceipt',
}

/**
 * Verifies an App Store receipt.
 *
 * @param receiptData - Base64-encoded receipt data from the App Store client.
 * @param useSandbox - When `true`, sends directly to the sandbox endpoint. When the production endpoint returns status 21007 (a sandbox receipt), it retries against sandbox ONLY if `APPLE_ALLOW_SANDBOX_RECEIPTS=true`; otherwise the sandbox receipt is rejected (fail-closed default).
 * @returns The parsed receipt verification response from Apple.
 * @throws {Error} When a sandbox receipt (status 21007) is presented but `APPLE_ALLOW_SANDBOX_RECEIPTS` is not explicitly enabled.
 */
export const verifyReceipt = async (
  receiptData: string,
  useSandbox = false,
): Promise<VerifyReceiptResponse> => {
  const sharedSecret = process.env.APPLE_SHARED_SECRET
  if (!sharedSecret) {
    // Fail BEFORE the network call, with a tagged config-not-configured error
    // (mirrors the Stripe bond's getClient()) — not by sending Apple a request
    // with `password: undefined` and letting it come back as status 21004
    // ("shared secret does not match"), which reads as "wrong secret" when the
    // real cause is "no secret at all," and which the bond adapter's catch
    // would otherwise swallow into the same `null` a genuine bad-receipt
    // returns.
    throw configNotConfiguredError('APPLE_SHARED_SECRET', 'payments')
  }

  const allowSandbox = appleSetting('APPLE_ALLOW_SANDBOX_RECEIPTS', 'false') === 'true'
  if (useSandbox && !allowSandbox) throw new Error('Sandbox receipts are not accepted.')
  const endpoint = useSandbox ? VERIFY_RECEIPT_URL.sandbox : VERIFY_RECEIPT_URL.production

  try {
    const response = await post<VerifyReceiptResponse>(endpoint, {
      'receipt-data': receiptData,
      password: sharedSecret,
      'exclude-old-transactions': true,
    })

    // Status 21007 means the receipt is from the sandbox environment.
    // Accepting a sandbox receipt grants a real entitlement, so it is a
    // money-affecting decision and is fail-closed: sandbox receipts are rejected
    // unless an operator explicitly opts in via APPLE_ALLOW_SANDBOX_RECEIPTS=true
    // (for local/CI testing). This is NOT gated on NODE_ENV — doing so failed
    // open whenever a deploy forgot to set it (the scaffold ships
    // NODE_ENV=development), letting an attacker claim premium with a free
    // sandbox receipt. Mirrors PAYMENT_NOTIFICATION_REQUIRE_SECRET's secure-ON
    // default.
    if (response.data.status === 21007 && !useSandbox) {
      if (!allowSandbox) {
        logger.warn('Rejecting Apple sandbox receipt (APPLE_ALLOW_SANDBOX_RECEIPTS is not enabled)')
        throw new Error('Sandbox receipts are not accepted.')
      }
      return verifyReceipt(receiptData, true)
    }
    if (response.data.environment === 'Sandbox' && !allowSandbox) {
      throw new Error('Sandbox receipts are not accepted.')
    }
    const bundleId = appleSetting('APPLE_IAP_BUNDLE_ID', '')
    if (response.data.status === 0 && bundleId && response.data.receipt?.bundle_id !== bundleId) {
      throw new Error('Receipt belongs to another App Store bundle.')
    }

    return response.data
  } catch (error) {
    logger.error('Apple receipt verification request failed')
    throw error
  }
}

/**
 * Maps Apple's documented `verifyReceipt` status codes to actionable descriptions.
 *
 * Apple reports failures as bare numeric statuses (e.g. `21004`), and a raw
 * "status 21004" log is ambiguous between a bad receipt and a server-side
 * misconfiguration — 21004 actually means the `APPLE_SHARED_SECRET` env var is
 * missing or wrong, which is an operator fix, not a client bug. Surfacing the
 * meaning next to the number keeps a failed verification debuggable from the log
 * line alone.
 *
 * @param status - The numeric `status` from Apple's verifyReceipt response.
 * @returns A human-readable explanation of the status (with the fix when it is a config issue).
 */
export const describeAppleStatus = (status: number): string => {
  const map: Record<number, string> = {
    21000: 'The request to Apple was not a valid JSON POST (malformed request).',
    21002: 'The receipt data was malformed or missing.',
    21003: 'The receipt could not be authenticated — not a genuine App Store receipt.',
    21004:
      'The shared secret does not match Apple’s records — APPLE_SHARED_SECRET is missing or wrong (App Store Connect → App Information → App-Specific Shared Secret).',
    21005: 'Apple’s receipt server is temporarily unavailable — retry later.',
    21006: 'The receipt is valid but the subscription has expired.',
    21007:
      'This is a SANDBOX receipt sent to the production endpoint (rejected unless APPLE_ALLOW_SANDBOX_RECEIPTS=true, for local/CI testing only).',
    21008: 'This is a PRODUCTION receipt sent to the sandbox endpoint.',
    21009: 'Internal Apple data access error — retry later.',
    21010: 'The user account cannot be found or has been deleted.',
  }
  return map[status] ?? 'Unrecognized Apple verifyReceipt status.'
}

/**
 * Extracts the subscription with the latest expiration date from a receipt verification response.
 * Checks both `latest_receipt_info` and `receipt.in_app` arrays.
 * @param response - The Apple receipt verification response.
 * @returns The in-app purchase entry with the latest `expires_date_ms`, or `null` if none found.
 */
export const getLatestSubscription = (response: VerifyReceiptResponse): InAppPurchase | null => {
  const subscriptions = response.latest_receipt_info || response.receipt?.in_app || []

  // Find the subscription with the latest expiration date
  return subscriptions.reduce<InAppPurchase | null>((latest, current) => {
    const currentExpires = parseAppleTimestamp(current.expires_date_ms)
    if (!Number.isFinite(currentExpires)) return latest
    if (!latest) return current

    const latestExpires = parseAppleTimestamp(latest.expires_date_ms)

    return currentExpires > latestExpires ? current : latest
  }, null)
}

/**
 * Read a receipt timestamp expressed as milliseconds since the Unix epoch.
 * @param value - The App Store timestamp field.
 */
function parseAppleTimestamp(value: string | undefined): number {
  return value && /^\d{1,16}$/.test(value) ? Number(value) : NaN
}

/**
 * Checks whether an Apple subscription is currently active (not expired and not canceled).
 * @param subscription - The in-app purchase entry to check, or `null`.
 * @returns `true` if the subscription's `expires_date_ms` is in the future and it has not been canceled.
 */
export const isSubscriptionActive = (subscription: InAppPurchase | null): boolean => {
  if (!subscription || !subscription.expires_date_ms) return false
  if (subscription.cancellation_date || subscription.cancellation_date_ms) return false

  const expiresAt = parseAppleTimestamp(subscription.expires_date_ms)
  return expiresAt > Date.now()
}

/**
 * Reads the auto-renew flag for a subscription out of a receipt response's
 * `pending_renewal_info` — the ONLY field Apple uses to report whether
 * auto-renew is currently on, independent of whether the subscription is
 * still paid-through (`cancellation_date` unset) or not.
 * @param response - The Apple receipt verification response containing `pending_renewal_info`.
 * @param originalTransactionId - The original transaction ID to match in the renewal info array.
 * @returns `true` if auto-renew is on, `false` if off, or `undefined` if no matching renewal info found (e.g. the response has no `pending_renewal_info` at all).
 */
export const getAutoRenewStatus = (
  response: VerifyReceiptResponse,
  originalTransactionId: string,
): boolean | undefined => {
  const renewal = response.pending_renewal_info?.find(
    (r: PendingRenewal) => r.original_transaction_id === originalTransactionId,
  )

  if (renewal?.auto_renew_status === '1') return true
  if (renewal?.auto_renew_status === '0') return false

  return undefined
}

/**
 * Normalizes an Apple in-app purchase entry to the provider-agnostic `NormalizedSubscription` interface.
 * Maps Apple-specific fields (`expires_date_ms`, `is_trial_period`, `cancellation_date`) to standard status values.
 * @param subscription - The Apple in-app purchase entry to normalize.
 * @param renewalResponse - Optional: the full receipt response `subscription` was extracted from
 *   (via {@link getLatestSubscription}). When provided, `willRenew` is read from its
 *   `pending_renewal_info.auto_renew_status` (via {@link getAutoRenewStatus}) — the actual
 *   auto-renew toggle — instead of being INFERRED from `isActive && !cancellation_date`. The
 *   inferred fallback conflates "not canceled/refunded" with "auto-renew is on": a user who
 *   turned OFF auto-renew mid-period (no `cancellation_date` — they keep access through the
 *   paid period) would otherwise report `willRenew: true` right up until expiry.
 * @returns A `NormalizedSubscription` with provider set to `'apple'` and dates converted to millisecond timestamps.
 */
export const normalizeSubscription = (
  subscription: InAppPurchase,
  renewalResponse?: VerifyReceiptResponse,
): NormalizedSubscription => {
  const expiresAt = parseAppleTimestamp(subscription.expires_date_ms) || 0
  const purchasedAt = parseAppleTimestamp(subscription.purchase_date_ms)
  const canceledAt = parseAppleTimestamp(subscription.cancellation_date_ms)
  const isActive = isSubscriptionActive(subscription)
  const canceled = !!(subscription.cancellation_date || subscription.cancellation_date_ms)
  const isTrial = subscription.is_trial_period === 'true'

  // Prefer the actual auto-renew flag when a renewal response was given; fall
  // back to the isActive-based inference (matches the historical behavior)
  // only when pending_renewal_info wasn't supplied/found.
  const willRenew =
    (renewalResponse
      ? getAutoRenewStatus(renewalResponse, subscription.original_transaction_id)
      : undefined) ?? isActive

  return {
    provider: 'apple',
    subscriptionId: subscription.original_transaction_id,
    productId: subscription.product_id,
    status: canceled ? 'canceled' : isActive ? (isTrial ? 'trialing' : 'active') : 'expired',
    isActive,
    currentPeriodStart: Number.isFinite(purchasedAt) ? purchasedAt : undefined,
    currentPeriodEnd: expiresAt,
    willRenew,
    canceledAt: Number.isFinite(canceledAt) ? canceledAt : undefined,
    rawData: subscription,
  }
}
