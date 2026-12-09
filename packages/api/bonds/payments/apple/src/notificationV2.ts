/**
 * Apple App Store Server Notifications V2 (`signedPayload` JWS) parsing.
 *
 * @module
 */

import { getLogger } from '@molecule/api-bond'
import type { ParsedNotification } from '@molecule/api-payments'

const logger = getLogger()

import { APPLE_ROOT_CA_G3_DER } from './appleRootCertificate.js'
import { decodeAndVerifyJWS } from './jws.js'
import { appleSetting } from './settings.js'
import { subscriptionEvent } from './subscriptionEvent.js'

/** Shape of the decoded outer `signedPayload` JWS payload. */
interface DecodedNotificationPayload {
  notificationType?: string
  subtype?: string
  data?: {
    bundleId?: string
    environment?: string
    signedTransactionInfo?: string
    signedRenewalInfo?: string
  }
}

/** Shape of the decoded `signedTransactionInfo` nested JWS payload (the fields this bond uses). */
interface DecodedTransactionInfo {
  transactionId?: string
  originalTransactionId?: string
  productId?: string
  expiresDate?: number
  revocationDate?: number
  bundleId?: string
  environment?: string
}

/** Shape of the decoded `signedRenewalInfo` nested JWS payload (the fields this bond uses). */
interface DecodedRenewalInfo {
  autoRenewStatus?: number
  originalTransactionId?: string
  environment?: string
}

/**
 * Parses and authenticates an Apple App Store Server Notifications V2
 * `signedPayload`.
 *
 * @remarks
 * Unlike the legacy v1 path (which re-submits an embedded receipt to Apple's
 * `verifyReceipt` to authenticate a notification), v2's authenticity comes
 * ENTIRELY from the JWS signature: the outer payload, `signedTransactionInfo`,
 * and `signedRenewalInfo` are each independently signed with a certificate
 * chain (`x5c`) rooted at Apple's published Root CA - G3.
 * `decodeAndVerifyJWS` (see `jws.ts`) cryptographically verifies that chain
 * against the hardcoded `APPLE_ROOT_CA_G3_DER` before ANY field is trusted —
 * a forged `signedPayload` cannot produce a chain that terminates at Apple's
 * real root, so verification failure (for any reason: bad signature, wrong
 * algorithm, untrusted/expired certificate) is treated as unauthenticated and
 * rejected (`null`), matching the fail-closed contract of the v1 path. No
 * live call back to Apple is made — this is Apple's own documented model for
 * v2 (the signature chain IS the proof), not a shortcut.
 *
 * @param signedPayload - The raw `signedPayload` JWS string from the notification body.
 * @param trustedRoot - Trust anchor for this call. Defaults to Apple Root CA G3.
 * @returns The parsed notification, or `null` if it cannot be authenticated or carries no actionable entitlement change (e.g. a `TEST` notification).
 */
export const parseV2Notification = (
  signedPayload: string,
  trustedRoot = APPLE_ROOT_CA_G3_DER,
): ParsedNotification | null => {
  let payload: DecodedNotificationPayload
  try {
    payload = decodeAndVerifyJWS(signedPayload, trustedRoot) as DecodedNotificationPayload
  } catch (error) {
    logger.warn('Apple parseNotification (v2): signedPayload failed authentication — rejecting', {
      error,
    })
    return null
  }

  const notificationType = payload.notificationType

  if (!notificationType) {
    logger.warn('Apple parseNotification (v2): decoded payload missing notificationType')
    return null
  }

  // The dashboard "Send Test Notification" button — no entitlement change and
  // no transaction info to parse. Mirrors the Google bond's testNotification
  // handling: log at info, not error, so a working notification-URL wiring
  // check doesn't read as broken.
  if (notificationType === 'TEST') {
    logger.info('Apple parseNotification (v2): received TEST notification — wiring is working.')
    return null
  }
  if (notificationType === 'CONSUMPTION_REQUEST') return null

  const signedTransactionInfo = payload.data?.signedTransactionInfo
  if (!signedTransactionInfo) {
    logger.warn(
      `Apple parseNotification (v2): ${notificationType} notification missing signedTransactionInfo — rejecting`,
    )
    return null
  }
  const bundle = appleSetting('APPLE_IAP_BUNDLE_ID', '')
  const environment = payload.data?.environment
  if (!bundle || payload.data?.bundleId !== bundle) return null
  if (
    environment !== 'Production' &&
    (environment !== 'Sandbox' || appleSetting('APPLE_ALLOW_SANDBOX_RECEIPTS', 'false') !== 'true')
  ) {
    return null
  }

  let transactionInfo: DecodedTransactionInfo
  try {
    transactionInfo = decodeAndVerifyJWS(
      signedTransactionInfo,
      trustedRoot,
    ) as DecodedTransactionInfo
  } catch (error) {
    logger.warn(
      'Apple parseNotification (v2): signedTransactionInfo failed authentication — rejecting',
      { error },
    )
    return null
  }
  if (transactionInfo.bundleId !== bundle || transactionInfo.environment !== environment)
    return null
  const transactionId = transactionInfo.originalTransactionId || transactionInfo.transactionId
  if (!transactionId || !transactionInfo.productId) return null
  const type = subscriptionEvent(notificationType)
  const expires = transactionInfo.expiresDate
  const hasExpiry =
    typeof expires === 'number' && Number.isFinite(expires) && Math.abs(expires) <= 8.64e15
  const now = Date.now()
  if (
    (type === 'renewed' && (!hasExpiry || expires <= now || transactionInfo.revocationDate)) ||
    (type === 'expired' && hasExpiry && expires > now)
  )
    return null

  let autoRenews: boolean | undefined
  if (payload.data?.signedRenewalInfo) {
    try {
      const renewalInfo = decodeAndVerifyJWS(
        payload.data.signedRenewalInfo,
        trustedRoot,
      ) as DecodedRenewalInfo
      if (
        (renewalInfo.originalTransactionId === undefined ||
          renewalInfo.originalTransactionId === transactionId) &&
        (renewalInfo.environment === undefined || renewalInfo.environment === environment) &&
        (renewalInfo.autoRenewStatus === 0 || renewalInfo.autoRenewStatus === 1)
      )
        autoRenews = renewalInfo.autoRenewStatus === 1
    } catch (error) {
      // Renewal info is supplementary (auto-renew flag only) — a failure here
      // doesn't invalidate the already-authenticated transaction, so degrade
      // (autoRenews stays undefined) rather than reject the whole notification.
      logger.warn(
        'Apple parseNotification (v2): signedRenewalInfo failed authentication — ignoring',
        { error },
      )
    }
  }

  return {
    transactionId,
    productId: transactionInfo.productId,
    type,
    expiresAt: hasExpiry ? new Date(expires).toISOString() : undefined,
    autoRenews,
  }
}
