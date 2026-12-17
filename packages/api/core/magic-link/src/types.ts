/**
 * Type definitions for the magic-link core interface.
 *
 * @module
 */

/**
 * Input to `issue()`: who the link signs in, and what to do after.
 */
export interface MagicLinkIssueParams {
  /**
   * Address the link is emailed to. Trimmed and lowercased before it is
   * stored; addresses with spaces, commas, angle brackets or quotes are refused.
   */
  email: string

  /**
   * Your user's id, when the address already belongs to a known account.
   * Set it only from your own lookup of `email`, never from the request:
   * verify returns it, and a requester who could choose it could sign in as
   * that user with a link sent to their own inbox.
   */
  userId?: string

  /**
   * Same-origin path to open after sign-in (`/settings?tab=billing`). Must
   * start with a single `/`; `//host`, `/\host` and absolute URLs are refused.
   */
  redirectTo?: string

  /**
   * Lifetime in whole seconds. Defaults to 900 (15 minutes); values above
   * 3600 (1 hour) are capped to 3600.
   */
  ttlSeconds?: number

  /**
   * Small JSON-serializable object returned unchanged by a valid verify.
   * Build it on the server; never copy request fields into it that you will
   * later trust.
   */
  metadata?: Record<string, unknown>
}

/**
 * An issued link. `token` goes into the emailed URL and nowhere else.
 *
 * `token` is a non-enumerable property: `res.json(issued)`,
 * `JSON.stringify(issued)`, `{ ...issued }` and `console.log(issued)` all
 * leave it out. Read it explicitly as `issued.token` to build the email link.
 */
export interface MagicLinkIssued {
  /** Stable id of the link (not secret; safe to log and return). */
  id: string

  /** The secret, single-use token (256-bit, base64url). Email it; never return or log it. */
  token: string

  /** The normalized (trimmed, lowercased) address the link belongs to. */
  email: string

  /** ISO 8601 instant after which the token no longer verifies. */
  expiresAt: string
}

/**
 * A token that verified and has now been consumed. Sign in exactly this
 * user; never an email or user id taken from the request.
 */
export interface MagicLinkVerifySuccess {
  /** The token was valid and has been consumed. */
  valid: true

  /** Id of the consumed link. */
  id: string

  /** The normalized address the link was issued to. */
  email: string

  /** The `userId` passed to `issue()`, when one was. */
  userId?: string

  /** The validated same-origin path passed to `issue()`, when one was. */
  redirectTo?: string

  /** The `metadata` passed to `issue()`, when one was. */
  metadata?: Record<string, unknown>
}

/**
 * Why a token did not verify.
 *
 * - `invalid`: malformed, unknown, revoked, or removed by `pruneExpired()`.
 * - `expired`: known but past its expiry and never used.
 * - `used`: already consumed (every repeat of a consumed token gets this).
 */
export type MagicLinkInvalidReason = 'invalid' | 'expired' | 'used'

/**
 * A token that did not verify. Nothing was consumed.
 */
export interface MagicLinkVerifyFailure {
  /** The token did not verify. */
  valid: false

  /** Why it did not verify. */
  reason: MagicLinkInvalidReason
}

/**
 * Result of `verifyAndConsume()`: check `valid` before reading anything else.
 */
export type MagicLinkVerifyResult = MagicLinkVerifySuccess | MagicLinkVerifyFailure

/**
 * Machine-readable code of a {@link MagicLinkError}.
 *
 * - `invalid_email`: the address is missing or not a single plain address.
 * - `invalid_redirect`: `redirectTo` is not a same-origin path.
 * - `invalid_ttl`: `ttlSeconds` is not a positive whole number.
 * - `invalid_input`: any other bad argument (`userId`, `metadata`, a non-object).
 */
export type MagicLinkErrorCode =
  'invalid_email' | 'invalid_redirect' | 'invalid_ttl' | 'invalid_input'

/**
 * Magic-link provider interface. Bond packages implement it; apps call the
 * convenience functions of `@molecule/api-magic-link` instead.
 */
export interface MagicLinkProvider {
  /** Provider name, for logs. */
  readonly name: string

  /**
   * Issues a single-use sign-in link for an email address.
   *
   * @param params - The address plus optional user id, redirect path, lifetime and metadata.
   * @returns The issued link; `token` is non-enumerable.
   * @throws {MagicLinkError} On invalid input (400).
   */
  issue(params: MagicLinkIssueParams): Promise<MagicLinkIssued>

  /**
   * Verifies a token and, when it is valid, consumes it atomically: of any
   * number of concurrent or repeated calls with one token, exactly one gets
   * `valid: true` and every other gets `{ valid: false, reason: 'used' }`.
   *
   * @param token - The token from the submitted link (any value; never throws for a bad token).
   * @returns The verify result.
   */
  verifyAndConsume(token: string): Promise<MagicLinkVerifyResult>

  /**
   * Revokes every unused link issued to an address (live or expired).
   *
   * @param email - The address (normalized like `issue()` does).
   * @returns How many unused links were revoked.
   * @throws {MagicLinkError} `invalid_email` when the address is not a plain address.
   */
  revokeForEmail(email: string): Promise<number>

  /**
   * Deletes every link whose expiry has passed, used or not. Run it on a schedule.
   *
   * @returns How many links were deleted.
   */
  pruneExpired(): Promise<number>
}
