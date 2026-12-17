/**
 * Type definitions for the email verification core interface.
 *
 * @module
 */

/**
 * Every {@link EmailVerificationPurpose}, for runtime validation.
 */
export const EMAIL_VERIFICATION_PURPOSES = ['signup', 'email_change'] as const

/**
 * What a verification link proves:
 *
 * - `'signup'` — the user owns the address they signed up with.
 * - `'email_change'` — the user owns the NEW address they asked to switch to.
 *
 * Tokens of one purpose never satisfy the other, and issuing a token
 * supersedes only the user's earlier tokens of the same purpose.
 */
export type EmailVerificationPurpose = (typeof EMAIL_VERIFICATION_PURPOSES)[number]

/**
 * Every reason {@link VerifyEmailResult} can report for a rejected token.
 */
export const EMAIL_VERIFICATION_FAILURE_REASONS = [
  'invalid',
  'expired',
  'used',
  'superseded',
] as const

/**
 * Why a token was rejected:
 *
 * - `'invalid'` — no such token (mistyped, truncated, forged, revoked or pruned).
 * - `'expired'` — the token's time to live has passed.
 * - `'used'` — the token was already redeemed; links are single-use.
 * - `'superseded'` — a newer token of the same purpose was issued to the user,
 *   so this older link no longer works.
 */
export type EmailVerificationFailureReason = (typeof EMAIL_VERIFICATION_FAILURE_REASONS)[number]

/**
 * Parameters for {@link EmailVerificationProvider.issue}.
 */
export interface IssueVerificationParams {
  /** Stable server-side id of the user the address belongs to. */
  userId: string

  /**
   * The address being verified — the signup address, or the NEW address for
   * `'email_change'`. Send the link to exactly this address.
   */
  email: string

  /** What the link proves. Defaults to `'signup'`. */
  purpose?: EmailVerificationPurpose

  /** Seconds until the token expires. Defaults to the provider's TTL (24 hours by default). */
  ttlSeconds?: number
}

/**
 * A freshly issued verification token.
 */
export interface IssuedVerification {
  /** Opaque id of the stored verification record (safe to log). */
  id: string

  /**
   * The raw secret token. Put it ONLY in the link emailed to {@link email};
   * never return it in an API response, log it, or store it — the provider
   * keeps only its hash, so it cannot be shown again.
   */
  token: string

  /** The user the token was issued for. */
  userId: string

  /** The address the token verifies. */
  email: string

  /** What the token proves. */
  purpose: EmailVerificationPurpose

  /** When the token expires, as an ISO 8601 timestamp. */
  expiresAt: string
}

/**
 * The outcome of {@link EmailVerificationProvider.verify}. A `valid: true`
 * result means the token was consumed by this call and will never verify again.
 */
export type VerifyEmailResult =
  | {
      /** The token was valid and has now been consumed. */
      valid: true

      /** The user the token was issued for. */
      userId: string

      /** The address the token proves the user controls. */
      email: string

      /** What the token proves. */
      purpose: EmailVerificationPurpose
    }
  | {
      /** The token was rejected; nothing was changed. */
      valid: false

      /** Why the token was rejected. */
      reason: EmailVerificationFailureReason
    }

/**
 * Email verification provider interface.
 *
 * All email verification providers must implement this interface.
 */
export interface EmailVerificationProvider {
  /** Provider name, for logs and diagnostics. */
  readonly name: string

  /**
   * Issues a single-use verification token for `email`, superseding every
   * earlier unused token of the same `userId` and `purpose`.
   *
   * @param params - The user, the address, the purpose and an optional TTL.
   * @returns The issued token and its metadata.
   */
  issue(params: IssueVerificationParams): Promise<IssuedVerification>

  /**
   * Checks a token and, when it is valid, atomically consumes it — exactly one
   * of any number of concurrent calls with the same token reports `valid: true`.
   *
   * @param token - The raw token from the verification link.
   * @returns The verified user, address and purpose, or why the token was rejected.
   */
  verify(token: string): Promise<VerifyEmailResult>

  /**
   * Revokes a user's verification tokens so none of them can verify again —
   * for example when the account is deleted or its address is changed some
   * other way.
   *
   * @param userId - The user whose tokens to revoke.
   * @param purpose - Only revoke tokens of this purpose; all purposes when omitted.
   * @returns How many still-redeemable tokens were revoked.
   */
  revokeForUser(userId: string, purpose?: EmailVerificationPurpose): Promise<number>

  /**
   * Deletes every token whose expiry has passed, used or not. Run it on a
   * schedule so the store does not grow without bound.
   *
   * @returns How many tokens were deleted.
   */
  pruneExpired(): Promise<number>
}
