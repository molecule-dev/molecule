/**
 * Configuration for the database-backed gift-cards provider.
 *
 * @module
 */

/**
 * Options for `createProvider()`. Every field is optional.
 */
export interface DatabaseGiftCardsConfig {
  /**
   * Table holding the cards (letters, digits and `_`; it is written into SQL).
   *
   * @defaultValue 'gift_cards'
   */
  tableName?: string

  /**
   * Table holding the ledger, one row per balance change (letters, digits and `_`).
   *
   * @defaultValue 'gift_card_transactions'
   */
  transactionsTableName?: string

  /**
   * Currency of a card issued without one (ISO 4217, any case).
   *
   * @defaultValue 'USD'
   */
  defaultCurrency?: string
}
