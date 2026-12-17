/**
 * Intercom Messenger identity verification.
 *
 * With identity verification on, the Messenger only accepts a signed-in
 * user when it also receives `user_hash = HMAC-SHA256(identitySecret,
 * userId)` as hex. Compute it on the server and send the hash (never the
 * secret) to the page that boots the Messenger, so nobody can open another
 * user's conversations by changing the `user_id` in their browser.
 *
 * @see https://www.intercom.com/help/en/articles/183-set-up-identity-verification-for-web-and-mobile
 *
 * @module
 */

import { createHmac } from 'node:crypto'

// Side-effect import: registers this bond's secret definitions.
import './secrets.js'

import { configNotConfiguredError } from '@molecule/api-secrets'

/**
 * Computes the Messenger `user_hash` for a signed-in user.
 *
 * Hash EXACTLY the value the Messenger is booted with as `user_id` (your
 * user id, the same value as the contact's `externalId`), or the `email`
 * when you boot it without a `user_id`.
 *
 * @param userIdentifier - The user's `user_id` (or email), as a string.
 * @param secret - The identity verification secret; defaults to `INTERCOM_IDENTITY_SECRET`, read on each call.
 * @returns The hex HMAC-SHA256 to pass as `user_hash`.
 * @throws {Error} A tagged config-missing error when no identity secret is configured.
 * @throws {TypeError} When `userIdentifier` is not a non-empty string.
 */
export const createIdentityVerificationHash = (userIdentifier: string, secret?: string): string => {
  const key = secret || process.env.INTERCOM_IDENTITY_SECRET
  if (!key) {
    throw configNotConfiguredError('INTERCOM_IDENTITY_SECRET', 'Intercom identity verification')
  }
  if (typeof userIdentifier !== 'string' || userIdentifier === '') {
    throw new TypeError(
      'createIdentityVerificationHash userIdentifier must be the non-empty user_id string the ' +
        'Messenger is booted with — convert a numeric id with String(user.id)',
    )
  }
  return createHmac('sha256', key).update(userIdentifier, 'utf8').digest('hex')
}
