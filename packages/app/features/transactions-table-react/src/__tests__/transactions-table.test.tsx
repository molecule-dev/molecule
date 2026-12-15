// @vitest-environment jsdom
/**
 * Unit tests for `TransactionsTable` composability (`children`, `className`,
 * and compound sub-components).
 *
 * @module
 */

import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'

vi.mock('@molecule/app-ui', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getClassMap: () =>
    new Proxy(
      {},
      {
        get(_t, prop) {
          if (prop === 'cn') {
            return (...cls: unknown[]) =>
              cls
                .flat(Infinity)
                .map((c) => (typeof c === 'function' ? c() : c))
                .filter((c) => typeof c === 'string' && c.length > 0)
                .join(' ')
          }
          const token = String(prop)
          if (token === 'iconGlyphFont') return token
          return (..._args: unknown[]) => token
        },
      },
    ),
}))

import type { TransactionRowData } from '../types.js'

const {
  TransactionsTable,
  TransactionsTableBody,
  TransactionsTableEmpty,
  TransactionsTableError,
  TransactionsTableFooter,
  TransactionsTableHeader,
} = await import('../TransactionsTable.js')

const sampleRow: TransactionRowData = {
  id: 't1',
  date: '2026-03-01T00:00:00',
  description: 'Groceries',
  categoryKey: 'groceries',
  categoryLabel: 'Groceries',
  account: 'Checking',
  amount: -54.2,
}

describe('TransactionsTable composability', () => {
  it('renders children without the default table when transactions is omitted and merges className', () => {
    const markup = renderToStaticMarkup(
      createElement(
        TransactionsTable,
        { className: 'composed-table' },
        createElement('div', { 'data-custom': '' }, 'Custom ledger'),
      ),
    )
    expect(markup).toContain('composed-table')
    expect(markup).toContain('data-custom=""')
    expect(markup).toContain('Custom ledger')
    expect(markup).not.toContain('<table')
  })

  it('renders compound sub-components with className and dataMolId', () => {
    const markup = renderToStaticMarkup(
      createElement(
        TransactionsTable,
        { className: 'composed-table' },
        createElement(
          TransactionsTableHeader,
          { className: 'hdr-cls', dataMolId: 'tx-hdr' },
          'Ledger Header',
        ),
        createElement(
          TransactionsTableBody,
          { className: 'body-cls', dataMolId: 'tx-body' },
          'Ledger Body',
        ),
        createElement(
          TransactionsTableEmpty,
          { className: 'empty-cls', dataMolId: 'tx-empty' },
          'No Entries',
        ),
        createElement(
          TransactionsTableError,
          { className: 'err-cls', dataMolId: 'tx-err' },
          'Load Failed',
        ),
        createElement(
          TransactionsTableFooter,
          { className: 'ftr-cls', dataMolId: 'tx-ftr' },
          'Page 1 of 3',
        ),
      ),
    )
    expect(markup).toContain('data-mol-id="tx-hdr"')
    expect(markup).toContain('hdr-cls')
    expect(markup).toContain('Ledger Header')
    expect(markup).toContain('data-mol-id="tx-body"')
    expect(markup).toContain('body-cls')
    expect(markup).toContain('Ledger Body')
    expect(markup).toContain('data-mol-id="tx-empty"')
    expect(markup).toContain('empty-cls')
    expect(markup).toContain('No Entries')
    expect(markup).toContain('data-mol-id="tx-err"')
    expect(markup).toContain('role="alert"')
    expect(markup).toContain('err-cls')
    expect(markup).toContain('Load Failed')
    expect(markup).toContain('data-mol-id="tx-ftr"')
    expect(markup).toContain('ftr-cls')
    expect(markup).toContain('Page 1 of 3')
  })

  it('appends custom children alongside transactions data', () => {
    const markup = renderToStaticMarkup(
      createElement(
        TransactionsTable,
        { transactions: [sampleRow], className: 'mixed-table' },
        createElement('p', { 'data-summary': '' }, '1 row shown'),
      ),
    )
    expect(markup).toContain('mixed-table')
    expect(markup).toContain('Groceries')
    expect(markup).toContain('data-summary=""')
    expect(markup).toContain('1 row shown')
  })
})
