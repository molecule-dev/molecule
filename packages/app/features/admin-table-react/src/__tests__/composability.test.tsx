// @vitest-environment jsdom
/**
 * Composability of `AdminTable` and `AdminTableRowActions`: `children`
 * rendering and `className` merging. The same tests run against every
 * framework's port (`check-framework-conformance` holds the titles equal).
 *
 * @module
 */

import { cleanup, render } from '@testing-library/react'
import type { ReactNode } from 'react'
import { createElement } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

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
        const token = `cm-${String(prop)}`
        return (..._args: unknown[]) => token
      },
    }
    return new Proxy({}, handler)
  },
}))

vi.mock('@molecule/app-ui-react', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  Button: ({
    children,
    onClick,
    ['aria-label']: ariaLabel,
    ['aria-haspopup']: ariaHaspopup,
    ['aria-expanded']: ariaExpanded,
    ['data-mol-id']: dataMolId,
  }: {
    children?: ReactNode
    onClick?: (e: unknown) => void
    'aria-label'?: string
    'aria-haspopup'?: string
    'aria-expanded'?: boolean
    'data-mol-id'?: string
  }) =>
    createElement(
      'button',
      {
        onClick,
        'aria-label': ariaLabel,
        'aria-haspopup': ariaHaspopup,
        'aria-expanded': ariaExpanded,
        'data-mol-id': dataMolId,
      },
      children,
    ),
}))

const { AdminTable } = await import('../AdminTable.js')
const { AdminTableRowActions } = await import('../AdminTableRowActions.js')

afterEach(() => cleanup())

interface Row {
  id: string
  name: string
}

const rows: Row[] = [{ id: 'a', name: 'Alpha' }]
const columns = [{ id: 'name', header: 'Name', render: (r: Row) => r.name }]
const actions = [{ label: 'Edit', onSelect: () => {} }]
const EXTRA = '<span data-mol-id="at-extra">extra</span>'

describe('AdminTable composability', () => {
  it('renders AdminTable children inside the card, below the table and footer', () => {
    const { container: plainHost, unmount: unmountPlain } = render(
      createElement(AdminTable<Row>, {
        rows,
        columns,
        rowKey: (r) => r.id,
        footer: createElement('div', { 'data-footer': '' }, 'Footer'),
      }),
    )
    const plain = (plainHost.firstElementChild as HTMLElement).outerHTML
    unmountPlain()

    const { container: composedHost } = render(
      createElement(
        AdminTable<Row>,
        {
          rows,
          columns,
          rowKey: (r) => r.id,
          footer: createElement('div', { 'data-footer': '' }, 'Footer'),
        },
        createElement('span', { 'data-mol-id': 'at-extra' }, 'extra'),
      ),
    )
    const composed = (composedHost.firstElementChild as HTMLElement).outerHTML

    expect(composed).toBe(plain.replace(/<\/div>$/, `${EXTRA}</div>`))
  })

  it('merges AdminTable className onto the root element', () => {
    const { container: plainHost, unmount: unmountPlain } = render(
      createElement(AdminTable<Row>, { rows, columns, rowKey: (r) => r.id }),
    )
    const plain = [...(plainHost.firstElementChild as HTMLElement).classList]
    unmountPlain()

    const { container: mergedHost } = render(
      createElement(AdminTable<Row>, {
        rows,
        columns,
        rowKey: (r) => r.id,
        className: 'parity-cls',
      }),
    )
    const merged = [...(mergedHost.firstElementChild as HTMLElement).classList]

    expect(plain.length).toBeGreaterThan(0)
    expect(plain).not.toContain('parity-cls')
    expect(merged).toEqual([...plain, 'parity-cls'])
  })

  it('renders AdminTableRowActions children inside the wrapper, after the trigger button', () => {
    const { container: plainHost, unmount: unmountPlain } = render(
      createElement(AdminTableRowActions<Row>, { row: rows[0]!, actions }),
    )
    const plain = (plainHost.firstElementChild as HTMLElement).outerHTML
    unmountPlain()

    const { container: composedHost } = render(
      createElement(
        AdminTableRowActions<Row>,
        { row: rows[0]!, actions },
        createElement('span', { 'data-mol-id': 'at-extra' }, 'extra'),
      ),
    )
    const composed = (composedHost.firstElementChild as HTMLElement).outerHTML

    expect(composed).toBe(plain.replace(/<\/div>$/, `${EXTRA}</div>`))
  })

  it('merges AdminTableRowActions className onto the root element', () => {
    const { container: plainHost, unmount: unmountPlain } = render(
      createElement(AdminTableRowActions<Row>, { row: rows[0]!, actions }),
    )
    const plain = [...(plainHost.firstElementChild as HTMLElement).classList]
    unmountPlain()

    const { container: mergedHost } = render(
      createElement(AdminTableRowActions<Row>, {
        row: rows[0]!,
        actions,
        className: 'parity-cls',
      }),
    )
    const merged = [...(mergedHost.firstElementChild as HTMLElement).classList]

    expect(plain.length).toBeGreaterThan(0)
    expect(plain).not.toContain('parity-cls')
    expect(merged).toEqual([...plain, 'parity-cls'])
  })
})
