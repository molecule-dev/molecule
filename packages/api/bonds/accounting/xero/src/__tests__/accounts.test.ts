/**
 * Tests for the Xero chart of accounts: `listAccounts()`.
 *
 * @module
 */

import { describe, expect, it, vi } from 'vitest'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

import { listAccounts } from '../accounts.js'
import { XeroApiError } from '../index.js'
import { callLines, jsonResponse, rejectionOf, respondWith, useXeroTestEnv } from './helpers.js'

describe('listAccounts', () => {
  useXeroTestEnv()

  it('maps every account, archived ones included, as Xero reports them', async () => {
    respondWith(
      jsonResponse(200, {
        Accounts: [
          {
            AccountID: 'ebd06280-af70-4bed-97c6-7451a454ad85',
            Code: '200',
            Name: 'Sales',
            Type: 'REVENUE',
            Status: 'ACTIVE',
            TaxType: 'OUTPUT2',
            Class: 'REVENUE',
          },
          {
            AccountID: '13918178-849a-4823-9a31-57b7eac713d7',
            Name: 'Business Bank Account',
            Type: 'BANK',
            Status: 'ACTIVE',
            BankAccountNumber: '0000000000',
          },
          {
            AccountID: 'c563b607-fb0e-4d8f-9a6b-5e8f2e1e6c1a',
            Code: '429',
            Name: 'General Expenses',
            Type: 'EXPENSE',
            Status: 'ARCHIVED',
          },
        ],
      }),
    )

    await expect(listAccounts({})).resolves.toEqual([
      {
        id: 'ebd06280-af70-4bed-97c6-7451a454ad85',
        code: '200',
        name: 'Sales',
        type: 'REVENUE',
        status: 'ACTIVE',
      },
      {
        id: '13918178-849a-4823-9a31-57b7eac713d7',
        code: '',
        name: 'Business Bank Account',
        type: 'BANK',
        status: 'ACTIVE',
      },
      {
        id: 'c563b607-fb0e-4d8f-9a6b-5e8f2e1e6c1a',
        code: '429',
        name: 'General Expenses',
        type: 'EXPENSE',
        status: 'ARCHIVED',
      },
    ])
    expect(callLines()).toEqual(['GET /Accounts'])
  })

  it('leaves out a status Xero did not send', async () => {
    respondWith(
      jsonResponse(200, {
        Accounts: [
          {
            AccountID: 'ebd06280-af70-4bed-97c6-7451a454ad85',
            Code: '200',
            Name: 'Sales',
            Type: 'REVENUE',
          },
        ],
      }),
    )

    const [account] = await listAccounts({})

    expect(account).not.toHaveProperty('status')
  })

  it('throws XeroApiError for an account without a type', async () => {
    respondWith(
      jsonResponse(200, {
        Accounts: [{ AccountID: 'ebd06280-af70-4bed-97c6-7451a454ad85', Name: 'Sales' }],
      }),
    )

    const error = await rejectionOf(() => listAccounts({}))

    expect(error).toBeInstanceOf(XeroApiError)
    expect((error as Error).message).toMatch(
      /listAccounts returned a body that is not a list of readable accounts/,
    )
  })

  it('throws XeroApiError for a body without an Accounts array', async () => {
    respondWith(jsonResponse(200))

    await expect(listAccounts({})).rejects.toThrow(/not an object with an Accounts array/)
  })
})
