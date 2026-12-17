/**
 * Plaid bank-connections provider implementation.
 *
 * @module
 */

import type {
  BankAccount,
  BankConnectionsProvider,
  BankExchangeResult,
  BankLinkTokenParams,
  BankLinkTokenResult,
  BankTransaction,
  BankTransactionSyncOptions,
  BankTransactionSyncResult,
} from '@molecule/api-bank-connections'

import { invalidResponse, isRecord, plaidRequest, stringOf } from './client.js'

/** Products a link token enables when `products` is not given. */
export const PLAID_DEFAULT_PRODUCTS: readonly string[] = ['transactions']

/** Country codes a link token offers when `countryCodes` is not given. */
export const PLAID_DEFAULT_COUNTRY_CODES: readonly string[] = ['US']

/** The Link display language when `language` is not given. */
export const PLAID_DEFAULT_LANGUAGE = 'en'

/** The largest page `/transactions/sync` accepts. */
export const PLAID_MAX_SYNC_COUNT = 500

/**
 * Throws a `TypeError` naming the parameter unless the value is a non-empty string.
 * @param value - The value to check.
 * @param name - The parameter name, for the message.
 * @returns The value, typed as a string.
 * @throws {TypeError} When the value is missing, empty or not a string.
 */
const requireText = (value: unknown, name: string): string => {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new TypeError(`${name} must be a non-empty string.`)
  }
  return value
}

/**
 * Reads a number-or-null property, treating anything else as `null`.
 * @param body - The JSON object.
 * @param key - The property to read.
 * @returns The finite number, or `null`.
 */
const amountOrNull = (body: Record<string, unknown>, key: string): number | null => {
  const value = body[key]
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

/**
 * Picks the ISO currency code, falling back to Plaid's unofficial code
 * (crypto, loyalty points) when the official one is absent.
 * @param body - A Plaid object with `iso_currency_code` / `unofficial_currency_code`.
 * @returns The currency code, or `null` when neither is present.
 */
const currencyOf = (body: Record<string, unknown>): string | null =>
  stringOf(body, 'iso_currency_code') ?? stringOf(body, 'unofficial_currency_code') ?? null

/**
 * Maps one Plaid account object to a `BankAccount`.
 * @param raw - An element of `/accounts/get`'s `accounts` array.
 * @param requestId - Plaid's `request_id`, for errors.
 * @returns The account.
 * @throws {PlaidApiError} When the account lacks its id, name, type or balances.
 */
const mapAccount = (raw: unknown, requestId: string | undefined): BankAccount => {
  if (!isRecord(raw)) throw invalidResponse('accountsGet', 'an account is not an object', requestId)
  const id = stringOf(raw, 'account_id')
  const name = stringOf(raw, 'name')
  const type = stringOf(raw, 'type')
  const balances = raw.balances
  if (!id || !name || !type || !isRecord(balances)) {
    throw invalidResponse(
      'accountsGet',
      'an account lacks account_id, name, type or balances',
      requestId,
    )
  }
  const officialName = stringOf(raw, 'official_name')
  const mask = stringOf(raw, 'mask')
  const subtype = stringOf(raw, 'subtype')
  return {
    id,
    name,
    ...(officialName ? { officialName } : {}),
    ...(mask ? { mask } : {}),
    type,
    ...(subtype ? { subtype } : {}),
    balances: {
      current: amountOrNull(balances, 'current'),
      available: amountOrNull(balances, 'available'),
      ...('limit' in balances ? { limit: amountOrNull(balances, 'limit') } : {}),
      currencyCode: currencyOf(balances),
    },
  }
}

/**
 * Reads a transaction's category path: Plaid's current
 * `personal_finance_category` (primary, detailed) when present, else the
 * legacy `category` array.
 * @param raw - A Plaid transaction object.
 * @returns The category path, or `undefined` when Plaid sent none.
 */
const categoryOf = (raw: Record<string, unknown>): string[] | undefined => {
  const pfc = raw.personal_finance_category
  if (isRecord(pfc)) {
    const path = [stringOf(pfc, 'primary'), stringOf(pfc, 'detailed')].filter(
      (part): part is string => part !== undefined,
    )
    if (path.length > 0) return path
  }
  const legacy = raw.category
  if (Array.isArray(legacy)) {
    const path = legacy.filter((part): part is string => typeof part === 'string' && part !== '')
    if (path.length > 0) return path
  }
  return undefined
}

/**
 * Maps one Plaid transaction object to a `BankTransaction`.
 * @param raw - An element of `/transactions/sync`'s `added` or `modified` array.
 * @param requestId - Plaid's `request_id`, for errors.
 * @returns The transaction.
 * @throws {PlaidApiError} When the transaction lacks its id, account id, amount or date.
 */
const mapTransaction = (raw: unknown, requestId: string | undefined): BankTransaction => {
  if (!isRecord(raw)) {
    throw invalidResponse('transactionsSync', 'a transaction is not an object', requestId)
  }
  const id = stringOf(raw, 'transaction_id')
  const accountId = stringOf(raw, 'account_id')
  const amount = raw.amount
  const date = stringOf(raw, 'date')
  if (!id || !accountId || typeof amount !== 'number' || !Number.isFinite(amount) || !date) {
    throw invalidResponse(
      'transactionsSync',
      'a transaction lacks transaction_id, account_id, amount or date',
      requestId,
    )
  }
  const merchantName = stringOf(raw, 'merchant_name')
  const category = categoryOf(raw)
  return {
    id,
    accountId,
    amount,
    currencyCode: currencyOf(raw),
    date,
    name: stringOf(raw, 'name') ?? merchantName ?? '',
    ...(merchantName ? { merchantName } : {}),
    pending: raw.pending === true,
    ...(category ? { category } : {}),
  }
}

/**
 * Reads a transaction array from a sync response.
 * @param body - The `/transactions/sync` response.
 * @param key - `added` or `modified`.
 * @param requestId - Plaid's `request_id`, for errors.
 * @returns The mapped transactions.
 * @throws {PlaidApiError} When the field is not an array or an element is malformed.
 */
const transactionsOf = (
  body: Record<string, unknown>,
  key: 'added' | 'modified',
  requestId: string | undefined,
): BankTransaction[] => {
  const list = body[key]
  if (!Array.isArray(list)) {
    throw invalidResponse('transactionsSync', `${key} is not an array`, requestId)
  }
  return list.map((raw) => mapTransaction(raw, requestId))
}

/**
 * Creates a Link token for the signed-in user (`POST /link/token/create`).
 *
 * @param params - The user's id, the app name, and Link options.
 * @returns The link token and its expiry.
 * @throws {TypeError} When `userId` or `clientName` is empty.
 * @throws {PlaidApiError} When Plaid rejects the request or is unreachable.
 */
export const createLinkToken = async (
  params: BankLinkTokenParams,
): Promise<BankLinkTokenResult> => {
  const userId = requireText(params.userId, 'userId')
  const clientName = requireText(params.clientName, 'clientName')
  const body = await plaidRequest({
    operation: 'linkTokenCreate',
    path: '/link/token/create',
    body: {
      client_name: clientName,
      user: { client_user_id: userId },
      products: params.products ?? [...PLAID_DEFAULT_PRODUCTS],
      country_codes: params.countryCodes ?? [...PLAID_DEFAULT_COUNTRY_CODES],
      language: params.language ?? PLAID_DEFAULT_LANGUAGE,
      ...(params.redirectUri ? { redirect_uri: params.redirectUri } : {}),
      ...(params.webhookUrl ? { webhook: params.webhookUrl } : {}),
    },
  })
  const requestId = stringOf(body, 'request_id')
  const linkToken = stringOf(body, 'link_token')
  const expiration = stringOf(body, 'expiration')
  if (!linkToken || !expiration) {
    throw invalidResponse('linkTokenCreate', 'link_token or expiration is missing', requestId)
  }
  return { linkToken, expiration }
}

/**
 * Exchanges Link's one-time public token for the item's access token
 * (`POST /item/public_token/exchange`).
 *
 * @param publicToken - The public token from Link's `onSuccess` callback.
 * @returns The secret access token and the item id.
 * @throws {TypeError} When `publicToken` is empty.
 * @throws {PlaidApiError} When Plaid rejects the token (expired, already used) or is unreachable.
 */
export const exchangePublicToken = async (publicToken: string): Promise<BankExchangeResult> => {
  const token = requireText(publicToken, 'publicToken')
  const body = await plaidRequest({
    operation: 'itemPublicTokenExchange',
    path: '/item/public_token/exchange',
    body: { public_token: token },
    redact: [token],
  })
  const accessToken = stringOf(body, 'access_token')
  const itemId = stringOf(body, 'item_id')
  if (!accessToken || !itemId) {
    throw invalidResponse(
      'itemPublicTokenExchange',
      'access_token or item_id is missing',
      stringOf(body, 'request_id'),
    )
  }
  return { accessToken, itemId }
}

/**
 * Lists an item's accounts with their cached balances (`POST /accounts/get`).
 *
 * @param accessToken - The item's secret access token.
 * @returns The item's accounts.
 * @throws {TypeError} When `accessToken` is empty.
 * @throws {PlaidApiError} When Plaid rejects the request (e.g. `ITEM_LOGIN_REQUIRED`) or is unreachable.
 */
export const getAccounts = async (accessToken: string): Promise<BankAccount[]> => {
  const token = requireText(accessToken, 'accessToken')
  const body = await plaidRequest({
    operation: 'accountsGet',
    path: '/accounts/get',
    body: { access_token: token },
    redact: [token],
  })
  const requestId = stringOf(body, 'request_id')
  const accounts = body.accounts
  if (!Array.isArray(accounts)) {
    throw invalidResponse('accountsGet', 'accounts is not an array', requestId)
  }
  return accounts.map((raw) => mapAccount(raw, requestId))
}

/**
 * Fetches one page of transaction changes (`POST /transactions/sync`).
 *
 * @param accessToken - The item's secret access token.
 * @param options - The stored cursor (omit or `''` for the first sync) and a page size of 1–500.
 * @returns The added, modified and removed transactions plus the next cursor.
 * @throws {TypeError} When `accessToken` is empty.
 * @throws {RangeError} When `count` is not an integer from 1 to 500.
 * @throws {PlaidApiError} When Plaid rejects the request (e.g.
 *   `TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION`) or is unreachable.
 */
export const syncTransactions = async (
  accessToken: string,
  options: BankTransactionSyncOptions = {},
): Promise<BankTransactionSyncResult> => {
  const token = requireText(accessToken, 'accessToken')
  const { cursor, count } = options
  if (
    count !== undefined &&
    (!Number.isInteger(count) || count < 1 || count > PLAID_MAX_SYNC_COUNT)
  ) {
    throw new RangeError(`count must be an integer from 1 to ${PLAID_MAX_SYNC_COUNT}.`)
  }
  const body = await plaidRequest({
    operation: 'transactionsSync',
    path: '/transactions/sync',
    body: {
      access_token: token,
      ...(cursor ? { cursor } : {}),
      ...(count !== undefined ? { count } : {}),
    },
    redact: [token],
  })
  const requestId = stringOf(body, 'request_id')
  const removed = body.removed
  const nextCursor = body.next_cursor
  const hasMore = body.has_more
  if (!Array.isArray(removed) || typeof nextCursor !== 'string' || typeof hasMore !== 'boolean') {
    throw invalidResponse(
      'transactionsSync',
      'removed, next_cursor or has_more is missing',
      requestId,
    )
  }
  return {
    added: transactionsOf(body, 'added', requestId),
    modified: transactionsOf(body, 'modified', requestId),
    removed: removed.map((entry) => {
      const id = isRecord(entry) ? stringOf(entry, 'transaction_id') : undefined
      if (!id) {
        throw invalidResponse('transactionsSync', 'a removed entry lacks transaction_id', requestId)
      }
      return id
    }),
    nextCursor,
    hasMore,
  }
}

/**
 * Removes the item at Plaid (`POST /item/remove`); its access token stops working.
 *
 * @param accessToken - The item's secret access token.
 * @throws {TypeError} When `accessToken` is empty.
 * @throws {PlaidApiError} When Plaid rejects the request or is unreachable.
 */
export const removeConnection = async (accessToken: string): Promise<void> => {
  const token = requireText(accessToken, 'accessToken')
  await plaidRequest({
    operation: 'itemRemove',
    path: '/item/remove',
    body: { access_token: token },
    redact: [token],
  })
}

/**
 * The Plaid bank-connections provider implementing the standard interface.
 */
export const provider: BankConnectionsProvider = {
  name: 'plaid',
  createLinkToken,
  exchangePublicToken,
  getAccounts,
  syncTransactions,
  removeConnection,
}
