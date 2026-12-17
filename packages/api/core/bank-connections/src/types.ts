/**
 * Type definitions for the bank-connections core interface.
 *
 * @module
 */

/**
 * Options for creating a link token — the short-lived token the browser's
 * bank-link widget (e.g. Plaid Link) opens with.
 */
export interface BankLinkTokenParams {
  /**
   * YOUR app's stable id for the signed-in user (from the session, never from
   * the request body). The provider ties the connection to it; never pass an
   * email, phone number or other personal data here.
   */
  userId: string
  /** The app name the widget shows the user (Plaid: at most 30 characters). */
  clientName: string
  /** Provider products to enable (Plaid: `['transactions']` by default). */
  products?: string[]
  /** ISO 3166-1 alpha-2 country codes of the institutions to offer (default `['US']`). */
  countryCodes?: string[]
  /** The widget's display language (default `'en'`). */
  language?: string
  /** OAuth redirect URI, required by OAuth institutions; must be registered with the provider. */
  redirectUri?: string
  /** The URL the provider sends this connection's webhooks to. */
  webhookUrl?: string
}

/**
 * A freshly created link token. Send `linkToken` to the browser; it is safe
 * to expose and expires at `expiration`.
 */
export interface BankLinkTokenResult {
  /** The token the browser widget opens with. */
  linkToken: string
  /** When the link token expires (ISO 8601). */
  expiration: string
}

/**
 * The permanent credentials for one bank connection, returned by exchanging
 * the browser's one-time public token. `accessToken` is a SECRET: store it
 * server-side only (encrypted at rest) and never send it to the browser.
 */
export interface BankExchangeResult {
  /** The secret token every later call for this connection needs. */
  accessToken: string
  /** The provider's id for the connection (Plaid: the Item id); safe to store and log. */
  itemId: string
}

/**
 * Balances of one bank account, in the account's currency. A `null` amount
 * means the institution did not report it.
 */
export interface BankAccountBalances {
  /** The total amount in (or owed on) the account. */
  current: number | null
  /** The amount available to spend or withdraw. */
  available: number | null
  /** The credit limit, for credit accounts. */
  limit?: number | null
  /** ISO 4217 currency code of the amounts, or `null` when unknown. */
  currencyCode: string | null
}

/**
 * One account (checking, savings, credit card, loan, …) inside a bank
 * connection.
 */
export interface BankAccount {
  /** The provider's stable account id. */
  id: string
  /** The account name the user sees. */
  name: string
  /** The institution's official account name. */
  officialName?: string
  /** The last 2–4 digits of the account number. */
  mask?: string
  /** The account type (Plaid: `depository`, `credit`, `loan`, `investment`, `other`). */
  type: string
  /** The account subtype (Plaid: `checking`, `savings`, `credit card`, …). */
  subtype?: string
  /** The account's balances. */
  balances: BankAccountBalances
}

/**
 * One bank transaction.
 */
export interface BankTransaction {
  /** The provider's stable transaction id — use it as your row's unique key. */
  id: string
  /** The id of the account the transaction belongs to. */
  accountId: string
  /**
   * The amount in the account's currency. POSITIVE means money LEFT the
   * account (a purchase, a withdrawal); NEGATIVE means money ARRIVED (a
   * deposit, a refund). Display a deposit as income by flipping the sign.
   */
  amount: number
  /** ISO 4217 currency code of `amount`, or `null` when unknown. */
  currencyCode: string | null
  /** The posting (or, while pending, the authorization) date, `YYYY-MM-DD`. */
  date: string
  /** The transaction description. */
  name: string
  /** The cleaned-up merchant name, when the provider recognized one. */
  merchantName?: string
  /** Whether the transaction is still pending (it may change or disappear). */
  pending: boolean
  /** Category path, broadest first (e.g. `['FOOD_AND_DRINK', 'FOOD_AND_DRINK_RESTAURANT']`). */
  category?: string[]
}

/**
 * Options for one page of a transaction sync.
 */
export interface BankTransactionSyncOptions {
  /**
   * The `nextCursor` your app stored from the previous sync. Omit it (or pass
   * `''`) only for a connection's very first sync, which returns its full
   * history.
   */
  cursor?: string
  /** How many transactions one page may hold (Plaid: 1–500, default 100). */
  count?: number
}

/**
 * One page of transaction changes since the cursor.
 */
export interface BankTransactionSyncResult {
  /** New transactions: insert them. */
  added: BankTransaction[]
  /** Changed transactions: update the rows with the same `id`. */
  modified: BankTransaction[]
  /** Ids of transactions that no longer exist: delete those rows. */
  removed: string[]
  /** The cursor for the next call — store it with the connection after applying this page. */
  nextCursor: string
  /** Whether more pages are waiting: call again with `nextCursor` right away. */
  hasMore: boolean
}

/**
 * Bank-connections provider interface.
 *
 * All bank-connection providers must implement this interface. Bond
 * packages (e.g. `@molecule/api-bank-connections-plaid`) export a
 * `provider` that the application bonds with `setProvider()`.
 */
export interface BankConnectionsProvider {
  /** The provider's short name (e.g. `'plaid'`). */
  readonly name: string

  /**
   * Creates a short-lived link token for the browser's bank-link widget.
   *
   * @param params - The signed-in user's id, the app name, and widget options.
   * @returns The link token and its expiry.
   */
  createLinkToken(params: BankLinkTokenParams): Promise<BankLinkTokenResult>

  /**
   * Exchanges the one-time public token the widget hands the browser for the
   * connection's permanent access token.
   *
   * @param publicToken - The public token from the widget's success callback.
   * @returns The secret access token and the connection's item id.
   */
  exchangePublicToken(publicToken: string): Promise<BankExchangeResult>

  /**
   * Lists the accounts in a connection with their balances.
   *
   * @param accessToken - The connection's secret access token.
   * @returns The connection's accounts.
   */
  getAccounts(accessToken: string): Promise<BankAccount[]>

  /**
   * Fetches one page of transaction changes since `options.cursor`.
   *
   * @param accessToken - The connection's secret access token.
   * @param options - The stored cursor and an optional page size.
   * @returns The added, modified and removed transactions plus the next cursor.
   */
  syncTransactions(
    accessToken: string,
    options?: BankTransactionSyncOptions,
  ): Promise<BankTransactionSyncResult>

  /**
   * Disconnects the bank connection at the provider. The access token stops
   * working; delete it and the connection's data from your database too.
   *
   * @param accessToken - The connection's secret access token.
   */
  removeConnection(accessToken: string): Promise<void>
}
