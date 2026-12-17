/**
 * QuickBooks chart of accounts: `listAccounts()`.
 *
 * @see https://developer.intuit.com/app/developer/qbo/docs/api/accounting/all-entities/account
 *
 * @module
 */

import type { AccountingAccount } from '@molecule/api-accounting'

import { invalidResponse, queryAllRows, type QuickBooksCredentials } from './client.js'
import { isRecord, stringOf } from './values.js'

/** How many pages of 1,000 accounts `listAccounts()` reads before refusing. */
export const QUICKBOOKS_ACCOUNT_MAX_PAGES = 10

/**
 * Maps a QuickBooks Account to the core shape. `code` is the account's `Id`
 * — what a line's `AccountRef` takes — not the optional, user-entered
 * `AcctNum` most companies leave blank.
 * @param raw - One Account.
 * @returns The account, or `undefined` when the entry lacks an id, name or type.
 */
const toAccount = (raw: unknown): AccountingAccount | undefined => {
  const id = stringOf(raw, 'Id')
  const name = stringOf(raw, 'Name')
  const type = stringOf(raw, 'AccountType')
  if (!id || !name || !type || !isRecord(raw)) return undefined
  return { id, code: id, name, type, status: raw.Active === false ? 'INACTIVE' : 'ACTIVE' }
}

/**
 * Lists every account in the company's chart of accounts, inactive ones
 * included (filter on `status === 'ACTIVE'` to pick one for new lines).
 * @param credentials - Token / realm / sandbox overrides.
 * @returns The accounts, in QuickBooks' order.
 * @throws {QuickBooksApiError} When QuickBooks could not answer.
 */
export const listAccounts = async (
  credentials: QuickBooksCredentials,
): Promise<AccountingAccount[]> => {
  const rows = await queryAllRows(
    'listAccounts',
    // Without the Active filter QuickBooks returns active accounts only.
    { entity: 'Account', where: ['Active IN (true, false)'] },
    credentials,
    QUICKBOOKS_ACCOUNT_MAX_PAGES,
  )
  const accounts: AccountingAccount[] = []
  for (const row of rows) {
    const account = toAccount(row)
    if (!account) {
      throw invalidResponse(
        'listAccounts',
        { status: 200, body: row },
        'an Account with an Id, a Name and an AccountType',
      )
    }
    accounts.push(account)
  }
  return accounts
}
