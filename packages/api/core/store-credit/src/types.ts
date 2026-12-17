/**
 * Type definitions for the gift-cards core interface.
 *
 * @module
 */

/**
 * Lifecycle state of a gift card.
 *
 * - `active` — has a balance and can be redeemed.
 * - `depleted` — the balance reached zero; a refund makes it `active` again.
 * - `disabled` — switched off with `disable()`; never redeemable again.
 * - `expired` — `expiresAt` has passed; never redeemable again.
 */
export type GiftCardStatus = 'active' | 'depleted' | 'disabled' | 'expired'

/**
 * A gift card as stored and returned by every read. It never carries the
 * plaintext code: only `IssuedGiftCard`, returned once by `issue()`, does.
 */
export interface GiftCard {
  /** Unique identifier (UUID string). Store it with the order a card paid for. */
  id: string

  /** The last 4 characters of the normalized code, for display (`•••• WXYZ`). */
  codeLast4: string

  /** The balance the card was issued with, in integer minor units (cents). */
  initialBalanceCents: number

  /** The spendable balance now, in integer minor units (cents). Never negative. */
  balanceCents: number

  /** Upper-case ISO 4217 currency code (e.g. `'USD'`). */
  currency: string

  /** Lifecycle state. Only an `active` card can be redeemed. */
  status: GiftCardStatus

  /** Who the card was issued to, when given. */
  recipientEmail?: string

  /** ISO 8601 expiry time, or `null` when the card never expires. */
  expiresAt?: string | null

  /** Caller-defined JSON metadata (order id, campaign, …). */
  metadata?: Record<string, unknown>

  /** ISO 8601 issue time. */
  createdAt: string

  /** ISO 8601 time of the last balance or status change. */
  updatedAt: string
}

/**
 * The result of `issue()`: the card plus its plaintext `code`.
 *
 * The code is returned ONLY here, exactly once. Providers store a one-way
 * hash of it, so it can never be read back. Deliver it to the recipient
 * (email, receipt page) immediately and never log or persist it yourself.
 */
export type IssuedGiftCard = GiftCard & {
  /** The plaintext redemption code (e.g. `'7KQM-3XWD-9TPA-HC4N-B2RF'`). Shown once. */
  code: string
}

/** What a ledger entry did to the card's balance. */
export type GiftCardTransactionType = 'issue' | 'redeem' | 'refund' | 'adjust'

/**
 * One ledger entry. Every balance change writes exactly one, in the same
 * database transaction as the change itself.
 */
export interface GiftCardTransaction {
  /** Unique identifier (UUID string). */
  id: string

  /** The `id` of the card this entry belongs to. */
  cardId: string

  /** What the entry did: `issue` and `refund` add value, `redeem` removes it. */
  type: GiftCardTransactionType

  /**
   * The amount moved, in integer minor units (cents). Always positive for
   * `issue`, `redeem` and `refund` (the `type` gives the direction); an
   * `adjust` entry is signed.
   */
  amountCents: number

  /** The card's balance right after this entry, in cents. */
  balanceAfterCents: number

  /** The caller's reference (order id, refund id, …), when given. */
  referenceId?: string

  /** The idempotency key the entry was written under, when given. */
  idempotencyKey?: string

  /** ISO 8601 time of the entry. */
  createdAt: string
}

/**
 * Input for `issue()`.
 */
export interface IssueGiftCardInput {
  /** The starting balance in integer cents: a positive safe integer (`2500` = $25.00). */
  amountCents: number

  /** ISO 4217 currency code (any case). Defaults to the provider's currency (`'USD'`). */
  currency?: string

  /** The recipient's email address, stored for your records. */
  recipientEmail?: string

  /** When the card stops being redeemable. Must be in the future; `null` / omitted = never. */
  expiresAt?: Date | string | null

  /** Caller-defined JSON metadata (a plain object), e.g. `{ orderId }`. */
  metadata?: Record<string, unknown>
}

/**
 * Input for `redeem()`.
 */
export interface RedeemGiftCardInput {
  /** The plaintext code the customer entered. Case, spaces and hyphens are ignored. */
  code: string

  /** How much to take off the balance, in integer cents: a positive safe integer. */
  amountCents: number

  /** Your reference for this spend, e.g. the order id. Stored on the ledger entry. */
  referenceId?: string

  /**
   * A key unique to this spend (e.g. `redeem:<orderId>`). Retrying with the
   * same key returns the first result instead of charging the card again.
   */
  idempotencyKey?: string

  /**
   * The currency of the purchase. When given, a card in another currency is
   * refused with `currency_mismatch` instead of being charged. Pass it.
   */
  currency?: string
}

/**
 * Input for `refund()`.
 */
export interface RefundGiftCardInput {
  /** The `id` of the card to credit (from the redeem result you stored). */
  cardId: string

  /** How much to put back, in integer cents: a positive safe integer. */
  amountCents: number

  /** Your reference for this refund, e.g. the order or refund id. */
  referenceId?: string

  /**
   * A key unique to this refund (e.g. `refund:<orderId>`). Retrying with the
   * same key returns the first result instead of crediting the card again.
   */
  idempotencyKey?: string
}

/**
 * The result of a balance change: the card after the change and the ledger
 * entry it wrote.
 */
export interface GiftCardBalanceChange {
  /** The card after the change. */
  card: GiftCard

  /** The ledger entry for the change. */
  transaction: GiftCardTransaction
}

/**
 * Gift-cards provider interface. Every bond implements it.
 */
export interface GiftCardsProvider {
  /** Provider name (e.g. `'database'`). */
  readonly name: string

  /**
   * Issues a new card with a random code. This mints value: call it only
   * after the card was paid for, or from an admin-only route.
   *
   * @param params - The starting balance plus optional currency, recipient, expiry and metadata.
   * @returns The card with its plaintext `code` (returned only this once).
   * @throws {GiftCardError} `invalid_amount` or `invalid_input` (400).
   */
  issue(params: IssueGiftCardInput): Promise<IssuedGiftCard>

  /**
   * Looks a card up by its plaintext code (balance check). Unknown and
   * malformed codes return `null`.
   *
   * @param code - The code the customer entered.
   * @returns The card, or `null`.
   */
  getByCode(code: string): Promise<GiftCard | null>

  /**
   * Takes `amountCents` off an active card's balance, atomically: two
   * concurrent redemptions can never spend the same balance twice.
   *
   * @param params - The code, amount, and optional reference, idempotency key and currency.
   * @returns The card after the spend and its ledger entry.
   * @throws {GiftCardError} `invalid_amount` / `invalid_input` (400), `not_found` (404),
   *   `card_disabled`, `card_expired`, `insufficient_balance`, `currency_mismatch` or
   *   `idempotency_conflict` (409).
   */
  redeem(params: RedeemGiftCardInput): Promise<GiftCardBalanceChange>

  /**
   * Puts `amountCents` back on a card (e.g. the order it paid for was
   * cancelled). The balance can never rise above `initialBalanceCents`.
   *
   * @param params - The card id, amount, and optional reference and idempotency key.
   * @returns The card after the refund and its ledger entry.
   * @throws {GiftCardError} `invalid_amount` / `invalid_input` (400), `not_found` (404),
   *   `card_disabled`, `card_expired`, `refund_exceeds_redeemed` or
   *   `idempotency_conflict` (409).
   */
  refund(params: RefundGiftCardInput): Promise<GiftCardBalanceChange>

  /**
   * Disables a card permanently: it can no longer be redeemed or refunded.
   * Disabling a disabled card returns it unchanged.
   *
   * @param cardId - The card id.
   * @returns The disabled card.
   * @throws {GiftCardError} `not_found` (404) when no card has this id.
   */
  disable(cardId: string): Promise<GiftCard>

  /**
   * Lists a card's ledger, oldest first (the `issue` entry is first).
   *
   * @param cardId - The card id.
   * @returns The entries; empty when no card has this id.
   */
  getTransactions(cardId: string): Promise<GiftCardTransaction[]>
}

/**
 * Machine-readable gift-card error codes.
 */
export type GiftCardErrorCode =
  | 'invalid_input'
  | 'invalid_amount'
  | 'not_found'
  | 'card_disabled'
  | 'card_expired'
  | 'insufficient_balance'
  | 'refund_exceeds_redeemed'
  | 'currency_mismatch'
  | 'idempotency_conflict'
