// @vitest-environment jsdom
/**
 * Unit tests for the Svelte `TransactionsTable` — the port of
 * `@molecule/app-transactions-table-react/src/__tests__/` (the package smoke
 * test keeps React's name): the same behavioral assertions, rendered with a
 * real mount (jsdom) and asserted on the markup the component produces.
 *
 * @module
 */

import { createRawSnippet, flushSync, mount, type Snippet, unmount } from 'svelte'
import { afterEach, describe, expect, it, vi } from 'vitest'

// A ClassMap proxy echoing each accessed member back as its token (e.g.
// `transactionsTableShell`), so tests can assert which cm.* class was applied
// without a real bond — the same mock the React package's tests use.
vi.mock('@molecule/app-ui', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getClassMap: () => {
    const handler: ProxyHandler<Record<string, unknown>> = {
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
        return (..._args: unknown[]) => token
      },
    }
    return new Proxy({}, handler)
  },
}))

import {
  TransactionsTable,
  TransactionsTableBody,
  TransactionsTableEmpty,
  TransactionsTableError,
  TransactionsTableFooter,
  TransactionsTableHeader,
} from '../components.js'
import type { TransactionRowData, TransactionsTableProps } from '../types.js'

const raw = (html: string): Snippet => createRawSnippet(() => ({ render: () => html }))

afterEach(() => {
  document.body.innerHTML = ''
})

/** Two rows: one expense, one income. */
const rows: TransactionRowData[] = [
  {
    id: 't1',
    date: '2026-03-01T00:00:00',
    description: 'Groceries',
    categoryKey: 'Groceries',
    categoryLabel: 'Groceries',
    account: 'Checking',
    amount: -54.2,
  },
  {
    id: 't2',
    date: '2026-03-02T00:00:00',
    description: 'Salary',
    categoryKey: 'income',
    categoryLabel: 'Income',
    account: 'Savings',
    amount: 2450,
  },
]

/** Mounts a {@link TransactionsTable} and returns the host element and teardown. */
const render = (props: TransactionsTableProps): { host: HTMLElement; dispose: () => void } => {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const instance = mount(TransactionsTable, { target: host, props })
  flushSync()
  return {
    host,
    dispose: () => {
      unmount(instance)
      host.remove()
    },
  }
}

/** The markup of a mounted table, Angular-less (Svelte's comment anchors removed). */
const markup = (props: TransactionsTableProps): string => {
  const { host, dispose } = render(props)
  const html = host.innerHTML.replace(/<!--[^>]*-->/g, '')
  dispose()
  return html
}

describe('TransactionsTable', () => {
  it('renders the five columns with their default labels', () => {
    const html = markup({ transactions: rows })
    expect(html.match(/<th[ >]/g)).toHaveLength(5)
    for (const label of ['Date', 'Description', 'Category', 'Account', 'Amount'])
      expect(html).toContain(label)
  })

  it('renders the date, description, category, account and signed amount of each row', () => {
    const html = markup({ transactions: rows })
    expect(html).toContain('Mar 1, 2026')
    expect(html).toContain('Groceries')
    expect(html).toContain('Checking')
    expect(html).toContain('-$54.20')
    expect(html).toContain('+$2,450.00')
  })

  it('marks every row with its agent id', () => {
    expect(
      markup({ transactions: rows }).match(/data-mol-id="transactions-table-row"/g),
    ).toHaveLength(2)
  })

  it('renders six skeleton rows while loading', () => {
    const html = markup({ transactions: rows, loading: true })
    expect(html).toContain('data-mol-id="transactions-table-loading"')
    expect(html.match(/aria-hidden="true"/g)).toHaveLength(6)
    expect(html).not.toContain('Groceries')
  })

  it('renders the error state and calls onRetry from its button', () => {
    const onRetry = vi.fn()
    const { host, dispose } = render({ transactions: [], error: 'Boom', onRetry })
    expect(host.innerHTML).toContain('role="alert"')
    expect(host.textContent).toContain('Boom')
    const button = host.querySelector('button')
    expect(button?.textContent).toBe('Try again')
    button?.click()
    expect(onRetry).toHaveBeenCalledTimes(1)
    dispose()
  })

  it('omits the retry button without onRetry', () => {
    expect(markup({ transactions: [], error: 'Boom' })).not.toContain('<button')
  })

  it('renders the empty state only when there are no rows', () => {
    expect(markup({ transactions: [], emptyState: 'Nothing here' })).toContain(
      'data-mol-id="transactions-table-empty"',
    )
    expect(markup({ transactions: rows, emptyState: 'Nothing here' })).not.toContain(
      'transactions-table-empty',
    )
  })

  it('calls onRowClick with the clicked row and marks rows clickable', () => {
    const onRowClick = vi.fn()
    const { host, dispose } = render({ transactions: rows, onRowClick })
    const trs = host.querySelectorAll('tr[data-mol-id="transactions-table-row"]')
    expect(trs[0]?.getAttribute('class')).toContain('cursorPointer')
    ;(trs[0] as HTMLElement).click()
    expect(onRowClick).toHaveBeenCalledWith(rows[0])
    dispose()
  })

  it('leaves rows inert without onRowClick', () => {
    expect(markup({ transactions: rows })).not.toContain('cursorPointer')
  })

  it('uses the category style for a matching key and the neutral style otherwise', () => {
    const html = markup({
      transactions: rows,
      categoryStyles: { groceries: { bg: '#d1fae5', color: '#059669', icon: 'cart' } },
    })
    expect(html).toContain('cart')
    expect(html).toContain('receipt')
  })

  it('forwards className to the outer shell', () => {
    expect(markup({ transactions: rows, className: 'tx-class' })).toContain('tx-class')
  })

  it('renders a footer after the table', () => {
    expect(markup({ transactions: rows, footer: 'Page 1' })).toContain('Page 1')
  })

  it('renders children without the default table when transactions is omitted and merges className', () => {
    const html = markup({
      className: 'composed-table',
      children: raw('<div data-custom="">Custom ledger</div>'),
    })
    expect(html).toContain('composed-table')
    expect(html).toContain('data-custom=""')
    expect(html).toContain('Custom ledger')
    expect(html).not.toContain('<table')
  })

  it('renders compound sub-components with className and dataMolId', () => {
    const parts = [
      {
        comp: TransactionsTableHeader,
        props: { className: 'hdr-cls', dataMolId: 'tx-hdr', children: 'Ledger Header' },
      },
      {
        comp: TransactionsTableBody,
        props: { className: 'body-cls', dataMolId: 'tx-body', children: 'Ledger Body' },
      },
      {
        comp: TransactionsTableEmpty,
        props: { className: 'empty-cls', dataMolId: 'tx-empty', children: 'No Entries' },
      },
      {
        comp: TransactionsTableError,
        props: { className: 'err-cls', dataMolId: 'tx-err', children: 'Load Failed' },
      },
      {
        comp: TransactionsTableFooter,
        props: { className: 'ftr-cls', dataMolId: 'tx-ftr', children: 'Page 1 of 3' },
      },
    ]
    const html = parts
      .map(({ comp, props }) => {
        const host = document.createElement('div')
        document.body.appendChild(host)
        const instance = mount(comp, { target: host, props })
        flushSync()
        const out = host.innerHTML
        void unmount(instance)
        host.remove()
        return out
      })
      .join('')
    expect(html).toContain('data-mol-id="tx-hdr"')
    expect(html).toContain('hdr-cls')
    expect(html).toContain('Ledger Header')
    expect(html).toContain('data-mol-id="tx-body"')
    expect(html).toContain('body-cls')
    expect(html).toContain('Ledger Body')
    expect(html).toContain('data-mol-id="tx-empty"')
    expect(html).toContain('empty-cls')
    expect(html).toContain('No Entries')
    expect(html).toContain('data-mol-id="tx-err"')
    expect(html).toContain('role="alert"')
    expect(html).toContain('err-cls')
    expect(html).toContain('Load Failed')
    expect(html).toContain('data-mol-id="tx-ftr"')
    expect(html).toContain('ftr-cls')
    expect(html).toContain('Page 1 of 3')
  })

  it('appends custom children alongside transactions data', () => {
    const html = markup({
      transactions: [rows[0]],
      className: 'mixed-table',
      children: raw('<p data-summary="">1 row shown</p>'),
    })
    expect(html).toContain('mixed-table')
    expect(html).toContain('Groceries')
    expect(html).toContain('data-summary=""')
    expect(html).toContain('1 row shown')
  })
})
