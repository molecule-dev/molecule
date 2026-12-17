/**
 * Xero chart of accounts: `listAccounts()`.
 *
 * @see https://developer.xero.com/documentation/api/accounting/accounts
 *
 * @module
 */

import type { AccountingAccount } from '@molecule/api-accounting'

import { invalidResponse, type XeroCredentials, xeroRequest } from './client.js'
import { isRecord, stringOf } from './values.js'

/**
 * Maps a Xero account to the core shape.
 * @param raw - One entry of Xero's `Accounts` array.
 * @returns The account, or `undefined` when the entry lacks an id, name or type.
 */
const toAccount = (raw: unknown): AccountingAccount | undefined => {
  const id = stringOf(raw, 'AccountID')
  const name = stringOf(raw, 'Name')
  const type = stringOf(raw, 'Type')
  if (!id || !name || !type) return undefined
  const status = stringOf(raw, 'Status')
  return { id, code: stringOf(raw, 'Code') ?? '', name, type, ...(status ? { status } : {}) }
}

/**
 * Lists every account in the organisation's chart of accounts, archived ones
 * included (filter on `status === 'ACTIVE'` to pick one for new lines).
 * @param credentials - Token / tenant overrides.
 * @returns The accounts, in Xero's order.
 * @throws {XeroApiError} When Xero could not answer.
 */
export const listAccounts = async (credentials: XeroCredentials): Promise<AccountingAccount[]> => {
  const response = await xeroRequest(
    { operation: 'listAccounts', method: 'GET', path: '/Accounts' },
    credentials,
  )
  const raw = isRecord(response.body) ? response.body.Accounts : undefined
  if (!Array.isArray(raw)) {
    throw invalidResponse('listAccounts', response, 'an object with an Accounts array')
  }
  const accounts: AccountingAccount[] = []
  for (const entry of raw) {
    const account = toAccount(entry)
    if (!account) throw invalidResponse('listAccounts', response, 'a list of readable accounts')
    accounts.push(account)
  }
  return accounts
}
