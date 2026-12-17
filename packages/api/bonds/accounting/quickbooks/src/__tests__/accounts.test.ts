/**
 * Tests for the QuickBooks chart of accounts: `listAccounts()`.
 *
 * @module
 */

import { describe, expect, it, vi } from 'vitest'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

import { trackBondFailure } from '@molecule/api-analytics'

import { listAccounts } from '../accounts.js'
import {
  callLines,
  qbAccount,
  queryResponse,
  rejectionOf,
  respondWith,
  useQuickBooksTestEnv,
} from './helpers.js'

describe('listAccounts', () => {
  useQuickBooksTestEnv()

  it('lists active and inactive accounts, with the account id as the code lines post to', async () => {
    respondWith(
      queryResponse('Account', [
        qbAccount('79', 'Services', 'Income', { AcctNum: '4000' }),
        qbAccount('7', 'Utilities', 'Expense'),
        qbAccount('35', 'Checking', 'Bank'),
        qbAccount('90', 'Old Sales', 'Income', { Active: false }),
      ]),
    )

    const accounts = await listAccounts({})

    expect(callLines()).toEqual([
      'GET /query select * from Account where Active IN (true, false) STARTPOSITION 1 MAXRESULTS 1000',
    ])
    expect(accounts).toEqual([
      { id: '79', code: '79', name: 'Services', type: 'Income', status: 'ACTIVE' },
      { id: '7', code: '7', name: 'Utilities', type: 'Expense', status: 'ACTIVE' },
      { id: '35', code: '35', name: 'Checking', type: 'Bank', status: 'ACTIVE' },
      { id: '90', code: '90', name: 'Old Sales', type: 'Income', status: 'INACTIVE' },
    ])
  })

  it('returns an empty chart as an empty list', async () => {
    respondWith(queryResponse('Account', []))

    await expect(listAccounts({})).resolves.toEqual([])
  })

  it('reads past the first 1,000 accounts', async () => {
    const page = Array.from({ length: 1000 }, (_unused, index) =>
      qbAccount(String(index + 1), `Account ${index + 1}`, 'Expense'),
    )
    respondWith(
      queryResponse('Account', page),
      queryResponse('Account', [qbAccount('1001', 'Sales', 'Income')]),
    )

    const accounts = await listAccounts({})

    expect(accounts).toHaveLength(1001)
    expect(callLines()[1]).toBe(
      'GET /query select * from Account where Active IN (true, false) STARTPOSITION 1001 MAXRESULTS 1000',
    )
  })

  it.each([
    ['no id', { Id: undefined }],
    ['no name', { Name: '' }],
    ['no account type', { AccountType: undefined }],
  ])('rejects an account with %s as unreadable', async (_label, fields) => {
    respondWith(queryResponse('Account', [qbAccount('79', 'Services', 'Income', fields)]))

    const error = await rejectionOf(() => listAccounts({}))

    expect((error as Error).message).toMatch(
      /listAccounts returned a body that is not an Account with an Id, a Name and an AccountType/,
    )
    expect(trackBondFailure).toHaveBeenCalledWith(
      expect.objectContaining({
        operation: 'listAccounts',
        error: { name: 'QuickBooksInvalidResponse' },
      }),
    )
  })
})
