/**
 * Gift-cards bond accessor and convenience functions.
 *
 * Bond packages (e.g. `@molecule/api-store-credit-database`) export a
 * `provider`; the application bonds it with `setProvider()` at startup and
 * calls the convenience functions below, which delegate to it.
 *
 * @module
 */

import {
  bond,
  expectBond,
  get as bondGet,
  isBonded,
  require as bondRequire,
} from '@molecule/api-bond'

import type {
  GiftCard,
  GiftCardBalanceChange,
  GiftCardsProvider,
  GiftCardTransaction,
  IssuedGiftCard,
  IssueGiftCardInput,
  RedeemGiftCardInput,
  RefundGiftCardInput,
} from './types.js'

/** The bond category gift-cards providers are registered under. */
export const BOND_TYPE = 'gift-cards'
expectBond(BOND_TYPE)

/**
 * Registers a gift-cards provider as the active singleton. Called once during
 * application startup with a bond package's `provider`.
 *
 * @param provider - The gift-cards provider implementation to bond.
 */
export const setProvider = (provider: GiftCardsProvider): void => {
  bond(BOND_TYPE, provider)
}

/**
 * Retrieves the bonded gift-cards provider, or `undefined` when none is
 * bonded. Use `requireProvider()` (or the convenience functions) on paths
 * that need one.
 *
 * @returns The bonded provider, or `undefined`.
 */
export const getProvider = (): GiftCardsProvider | undefined => {
  return bondGet<GiftCardsProvider>(BOND_TYPE)
}

/**
 * Checks whether a gift-cards provider is currently bonded.
 *
 * @returns `true` if a gift-cards provider is bonded.
 */
export const hasProvider = (): boolean => {
  return isBonded(BOND_TYPE)
}

/**
 * Retrieves the bonded gift-cards provider, throwing if none is bonded.
 *
 * @returns The bonded provider.
 * @throws {Error} If no gift-cards provider has been bonded.
 */
export const requireProvider = (): GiftCardsProvider => {
  try {
    return bondRequire<GiftCardsProvider>(BOND_TYPE)
  } catch (error) {
    throw new Error(
      "Gift-cards provider not configured. Bond one at startup with setProvider(provider) from a bond such as '@molecule/api-store-credit-database'.",
      { cause: error },
    )
  }
}

/**
 * Issues a gift card with the bonded provider. This mints value: call it only
 * after the card was paid for, or from an admin-only route.
 *
 * @param params - The starting balance plus optional currency, recipient, expiry and metadata.
 * @returns The card with its plaintext `code` — returned only this once.
 * @throws {GiftCardError} `invalid_amount` or `invalid_input` (400).
 * @throws {Error} If no gift-cards provider has been bonded.
 */
export const issueGiftCard = async (params: IssueGiftCardInput): Promise<IssuedGiftCard> => {
  return requireProvider().issue(params)
}

/**
 * Looks a card up by its plaintext code with the bonded provider (balance check).
 *
 * @param code - The code the customer entered.
 * @returns The card, or `null` for an unknown or malformed code.
 * @throws {Error} If no gift-cards provider has been bonded.
 */
export const getGiftCardByCode = async (code: string): Promise<GiftCard | null> => {
  return requireProvider().getByCode(code)
}

/**
 * Spends from a card with the bonded provider, atomically.
 *
 * @param params - The code, amount, and optional reference, idempotency key and currency.
 * @returns The card after the spend and its ledger entry.
 * @throws {GiftCardError} On bad input (400), an unknown code (404) or a card that cannot pay (409).
 * @throws {Error} If no gift-cards provider has been bonded.
 */
export const redeemGiftCard = async (
  params: RedeemGiftCardInput,
): Promise<GiftCardBalanceChange> => {
  return requireProvider().redeem(params)
}

/**
 * Puts value back on a card with the bonded provider.
 *
 * @param params - The card id, amount, and optional reference and idempotency key.
 * @returns The card after the refund and its ledger entry.
 * @throws {GiftCardError} On bad input (400), an unknown card (404) or a refused refund (409).
 * @throws {Error} If no gift-cards provider has been bonded.
 */
export const refundGiftCard = async (
  params: RefundGiftCardInput,
): Promise<GiftCardBalanceChange> => {
  return requireProvider().refund(params)
}

/**
 * Disables a card permanently with the bonded provider.
 *
 * @param cardId - The card id.
 * @returns The disabled card.
 * @throws {GiftCardError} `not_found` (404) when no card has this id.
 * @throws {Error} If no gift-cards provider has been bonded.
 */
export const disableGiftCard = async (cardId: string): Promise<GiftCard> => {
  return requireProvider().disable(cardId)
}

/**
 * Lists a card's ledger, oldest first, with the bonded provider.
 *
 * @param cardId - The card id.
 * @returns The entries; empty when no card has this id.
 * @throws {Error} If no gift-cards provider has been bonded.
 */
export const getGiftCardTransactions = async (cardId: string): Promise<GiftCardTransaction[]> => {
  return requireProvider().getTransactions(cardId)
}
