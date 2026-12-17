/**
 * Bank-connections bond accessor and convenience functions.
 *
 * Bond packages (e.g. `@molecule/api-bank-connections-plaid`) export a
 * `provider`; the application bonds it with `setProvider()` at startup and
 * calls the convenience functions below from its own routes.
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
  BankAccount,
  BankConnectionsProvider,
  BankExchangeResult,
  BankLinkTokenParams,
  BankLinkTokenResult,
  BankTransactionSyncOptions,
  BankTransactionSyncResult,
} from './types.js'

/** The bond category bank-connection providers are registered under. */
export const BOND_TYPE = 'bank-connections'
expectBond(BOND_TYPE)

/**
 * Registers a bank-connections provider as the active singleton. Called once
 * during application startup with a bond package's `provider`.
 *
 * @param provider - The bank-connections provider implementation to bond.
 */
export const setProvider = (provider: BankConnectionsProvider): void => {
  bond(BOND_TYPE, provider)
}

/**
 * Retrieves the bonded bank-connections provider, or `undefined` when none is
 * bonded. Use `requireProvider()` (or the convenience functions) on paths
 * that must reach the bank.
 *
 * @returns The bonded bank-connections provider, or `undefined`.
 */
export const getProvider = (): BankConnectionsProvider | undefined => {
  return bondGet<BankConnectionsProvider>(BOND_TYPE)
}

/**
 * Checks whether a bank-connections provider is currently bonded.
 *
 * @returns `true` if a bank-connections provider is bonded.
 */
export const hasProvider = (): boolean => {
  return isBonded(BOND_TYPE)
}

/**
 * Retrieves the bonded bank-connections provider, throwing if none is bonded.
 *
 * @returns The bonded bank-connections provider.
 * @throws {Error} If no bank-connections provider has been bonded.
 */
export const requireProvider = (): BankConnectionsProvider => {
  return bondRequire<BankConnectionsProvider>(BOND_TYPE)
}

/**
 * Creates a short-lived link token for the browser's bank-link widget with
 * the bonded provider. Pass the signed-in user's id from the session.
 *
 * @param params - The user's id, the app name, and widget options.
 * @returns The link token (safe to send to the browser) and its expiry.
 * @throws {Error} If no bank-connections provider has been bonded.
 */
export const createLinkToken = async (
  params: BankLinkTokenParams,
): Promise<BankLinkTokenResult> => {
  return requireProvider().createLinkToken(params)
}

/**
 * Exchanges the widget's one-time public token for the connection's
 * permanent access token with the bonded provider. Store the result
 * server-side; never return `accessToken` to the browser.
 *
 * @param publicToken - The public token from the widget's success callback.
 * @returns The secret access token and the connection's item id.
 * @throws {Error} If no bank-connections provider has been bonded.
 */
export const exchangePublicToken = async (publicToken: string): Promise<BankExchangeResult> => {
  return requireProvider().exchangePublicToken(publicToken)
}

/**
 * Lists a connection's accounts with their balances using the bonded
 * provider.
 *
 * @param accessToken - The connection's secret access token.
 * @returns The connection's accounts.
 * @throws {Error} If no bank-connections provider has been bonded.
 */
export const getAccounts = async (accessToken: string): Promise<BankAccount[]> => {
  return requireProvider().getAccounts(accessToken)
}

/**
 * Fetches one page of transaction changes since the stored cursor using the
 * bonded provider. Apply the page, store `nextCursor`, and call again while
 * `hasMore` is `true`.
 *
 * @param accessToken - The connection's secret access token.
 * @param options - The stored cursor and an optional page size.
 * @returns The added, modified and removed transactions plus the next cursor.
 * @throws {Error} If no bank-connections provider has been bonded.
 */
export const syncTransactions = async (
  accessToken: string,
  options?: BankTransactionSyncOptions,
): Promise<BankTransactionSyncResult> => {
  return requireProvider().syncTransactions(accessToken, options)
}

/**
 * Disconnects a bank connection at the bonded provider. Delete the stored
 * access token and the connection's data afterwards.
 *
 * @param accessToken - The connection's secret access token.
 * @throws {Error} If no bank-connections provider has been bonded.
 */
export const removeConnection = async (accessToken: string): Promise<void> => {
  return requireProvider().removeConnection(accessToken)
}
