/**
 * Type definitions for the referral core interface.
 *
 * @module
 */

/**
 * A referral code a user shares. A new user who signs up with it is
 * attributed to the code's owner (the referrer).
 */
export interface ReferralCode {
  /** Unique identifier (UUID string). */
  id: string

  /** The id of the user who owns the code (the referrer). */
  userId: string

  /**
   * The code people type or follow in a link. Always upper case
   * (`REFERRAL_CODE_PATTERN`); lookups ignore case and surrounding spaces.
   */
  code: string

  /** `false` once the code is switched off; inactive codes attribute no signups. */
  active: boolean

  /** How many signups the code may attribute, or `null` for no limit. */
  maxUses?: number | null

  /** How many signups the code has attributed so far. */
  uses: number

  /** ISO 8601 expiry time, or `null` when the code never expires. */
  expiresAt?: string | null

  /** Caller-defined JSON metadata (campaign, channel, …). */
  metadata?: Record<string, unknown>

  /** ISO 8601 creation time. */
  createdAt: string
}

/**
 * Where a referral is in its lifecycle:
 *
 * - `pending` — the referee signed up with the code.
 * - `qualified` — the referee did what earns the reward (first purchase, …).
 * - `rewarded` — the reward was paid out to the referrer.
 * - `rejected` — the referral was refused (fraud review, refund, …) and earns nothing.
 *
 * Allowed moves: `pending → qualified → rewarded`, and `pending` or
 * `qualified → rejected`. Every other move throws `invalid_transition`.
 */
export type ReferralStatus = 'pending' | 'qualified' | 'rewarded' | 'rejected'

/**
 * One referred signup: the referee who used a code, and the referrer who owns it.
 */
export interface ReferralAttribution {
  /** Unique identifier (UUID string). */
  id: string

  /** The `id` of the `ReferralCode` that was used. */
  codeId: string

  /** The id of the user who owns the code. Taken from the code, never from the request. */
  referrerId: string

  /** The id of the user who signed up with the code. A user is referred at most once. */
  refereeId: string

  /** Where the referral is in its lifecycle. */
  status: ReferralStatus

  /** The reward set by `markQualified()`, in the currency's minor unit (cents). */
  rewardAmountCents?: number

  /** ISO 4217 currency of the reward, upper case (`'USD'`). */
  rewardCurrency?: string

  /** ISO 8601 signup-attribution time. */
  createdAt: string

  /** ISO 8601 time of the last status change. */
  updatedAt: string
}

/**
 * A referrer's referral counts and earned rewards.
 */
export interface ReferralStats {
  /** Referred signups in any status except `rejected`. */
  totalReferrals: number

  /** Referrals that reached `qualified` (including those since `rewarded`). */
  qualifiedReferrals: number

  /** Referrals in status `rewarded`. */
  rewardedReferrals: number

  /**
   * Sum of `rewardAmountCents` over `rewarded` referrals. Amounts are added
   * as-is, whatever their currency, so use one reward currency per app.
   */
  totalRewardCents: number
}

/**
 * Input for creating a referral code.
 */
export interface CreateReferralCodeInput {
  /** The id of the signed-in user who will own the code. Take it from the session. */
  userId: string

  /**
   * A custom code (4 to 32 letters, digits, `_` or `-`), stored upper case.
   * Omit it to get a cryptographically random code.
   */
  code?: string

  /** How many signups the code may attribute (a positive integer). Omit for no limit. */
  maxUses?: number

  /** When the code stops attributing signups. Must be in the future; `null` / omitted = never. */
  expiresAt?: Date | string | null

  /** Caller-defined JSON metadata (a plain object). */
  metadata?: Record<string, unknown>
}

/**
 * Input for attributing a new user's signup to a referral code.
 */
export interface AttributeSignupInput {
  /** The code the new user entered or followed (any case; surrounding spaces ignored). */
  code: string

  /** The id of the user who just signed up. Take it from the created account, never the request body. */
  refereeId: string
}

/**
 * The reward a qualified referral earns the referrer.
 */
export interface ReferralReward {
  /** The amount in the currency's minor unit (cents), a non-negative integer. */
  amountCents: number

  /** ISO 4217 currency code (`'USD'`, `'eur'`). Defaults to the provider's currency. */
  currency?: string
}

/**
 * Referral provider interface. Every bond implements it.
 */
export interface ReferralProvider {
  /** Provider name (e.g. `'database'`). */
  readonly name: string

  /**
   * Creates a referral code owned by `params.userId`. A user may own several
   * codes (one per campaign); show them with `listCodes()`.
   *
   * @param params - The owner plus optional custom code, use limit, expiry and metadata.
   * @returns The created code.
   * @throws {ReferralError} `invalid_input` / `invalid_code` (400) or `code_taken` (409).
   */
  createCode(params: CreateReferralCodeInput): Promise<ReferralCode>

  /**
   * Reads a code without using it. Returns inactive, expired and used-up
   * codes too; check `isReferralCodeUsable()` before telling a visitor the code works.
   *
   * @param code - The code (any case; surrounding spaces ignored).
   * @returns The code, or `null` when it is unknown or malformed.
   */
  getCode(code: string): Promise<ReferralCode | null>

  /**
   * Lists the codes a user owns, newest first.
   *
   * @param userId - The owner's id. Pass the signed-in user's id for "my codes".
   * @returns The user's codes.
   * @throws {ReferralError} `invalid_input` (400) for a missing or empty `userId`.
   */
  listCodes(userId: string): Promise<ReferralCode[]>

  /**
   * Attributes a new user's signup to the code's owner, in status `pending`,
   * and counts one use of the code atomically.
   *
   * @param params - The code the referee used and the referee's id.
   * @returns The new attribution.
   * @throws {ReferralError} `code_not_found` (404); `code_inactive`, `code_expired`
   *   or `code_exhausted` (410); `self_referral` (400) when the referee owns the
   *   code; `already_attributed` (409) when the referee was already referred;
   *   `invalid_input` (400).
   */
  attributeSignup(params: AttributeSignupInput): Promise<ReferralAttribution>

  /**
   * Reads the attribution of a referee, e.g. to qualify it on their first purchase.
   *
   * @param refereeId - The referred user's id.
   * @returns The attribution, or `null` when the user was not referred.
   * @throws {ReferralError} `invalid_input` (400) for a missing or empty `refereeId`.
   */
  getAttributionForReferee(refereeId: string): Promise<ReferralAttribution | null>

  /**
   * Moves a `pending` referral to `qualified`, recording the reward it earns.
   *
   * @param attributionId - The attribution's id.
   * @param reward - The reward amount (cents) and currency.
   * @returns The updated attribution.
   * @throws {ReferralError} `attribution_not_found` (404); `invalid_transition`
   *   (409) when it is not `pending` (a second call never qualifies it twice);
   *   `invalid_input` (400) for a bad reward.
   */
  markQualified(attributionId: string, reward?: ReferralReward): Promise<ReferralAttribution>

  /**
   * Moves a `qualified` referral to `rewarded`. Exactly one concurrent call
   * succeeds; pay the referrer only after it resolves.
   *
   * @param attributionId - The attribution's id.
   * @returns The updated attribution.
   * @throws {ReferralError} `attribution_not_found` (404) or `invalid_transition`
   *   (409) when it is not `qualified`.
   */
  markRewarded(attributionId: string): Promise<ReferralAttribution>

  /**
   * Moves a `pending` or `qualified` referral to `rejected`; it then earns
   * nothing and leaves the referrer's stats. The code use stays counted, and
   * the referee stays attributed, so they cannot be referred again.
   *
   * @param attributionId - The attribution's id.
   * @returns The updated attribution.
   * @throws {ReferralError} `attribution_not_found` (404) or `invalid_transition`
   *   (409) when it is already `rewarded` or `rejected`.
   */
  markRejected(attributionId: string): Promise<ReferralAttribution>

  /**
   * Reads a referrer's referral counts and rewarded total.
   *
   * @param userId - The referrer's id.
   * @returns The stats (all zero for a user with no referrals).
   * @throws {ReferralError} `invalid_input` (400) for a missing or empty `userId`.
   */
  getStats(userId: string): Promise<ReferralStats>
}

/**
 * Machine-readable referral error codes.
 */
export type ReferralErrorCode =
  | 'invalid_input'
  | 'invalid_code'
  | 'code_taken'
  | 'code_not_found'
  | 'code_inactive'
  | 'code_expired'
  | 'code_exhausted'
  | 'self_referral'
  | 'already_attributed'
  | 'attribution_not_found'
  | 'invalid_transition'
