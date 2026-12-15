// @vitest-environment jsdom
/**
 * Composability of `AdminTable` and `AdminTableRowActions`: `children`
 * rendering and `className` merging.
 * Port of `@molecule/app-admin-table-react/src/__tests__/composability.test.tsx`.
 *
 * @module
 */

import type { JSX } from 'solid-js'
import { render } from 'solid-js/web'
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

vi.mock('@molecule/app-ui-solid', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  Button: (props: {
    children?: JSX.Element
    onClick?: (event: MouseEvent) => void
    'aria-label'?: string
    'aria-haspopup'?: boolean | 'false' | 'true' | 'menu' | 'listbox' | 'tree' | 'grid' | 'dialog'
    'aria-expanded'?: boolean | 'false' | 'true'
    'data-mol-id'?: string
  }) => (
    <button
      onClick={(e) => props.onClick?.(e)}
      aria-label={props['aria-label']}
      aria-haspopup={props['aria-haspopup']}
      aria-expanded={props['aria-expanded']}
      data-mol-id={props['data-mol-id']}
    >
      {props.children}
    </button>
  ),
}))

const { AdminTable } = await import('../AdminTable.jsx')
const { AdminTableRowActions } = await import('../AdminTableRowActions.jsx')

interface Row {
  id: string
  name: string
}

const rows: Row[] = [{ id: 'a', name: 'Alpha' }]
const columns = [{ id: 'name', header: 'Name', render: (r: Row) => r.name }]
const actions = [{ label: 'Edit', onSelect: () => {} }]
const EXTRA = '<span data-mol-id="at-extra">extra</span>'

const disposers: Array<() => void> = []

afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose()
  document.body.innerHTML = ''
})

function renderRoot(view: () => JSX.Element): HTMLElement {
  const host = document.createElement('div')
  document.body.appendChild(host)
  disposers.push(render(view, host))
  return host.firstElementChild as HTMLElement
}

describe('AdminTable composability', () => {
  it('renders AdminTable children inside the card, below the table and footer', () => {
    const plain = renderRoot(() => (
      <AdminTable
        rows={rows}
        columns={columns}
        rowKey={(r) => r.id}
        footer={<div data-footer="">Footer</div>}
      />
    )).outerHTML
    const composed = renderRoot(() => (
      <AdminTable
        rows={rows}
        columns={columns}
        rowKey={(r) => r.id}
        footer={<div data-footer="">Footer</div>}
      >
        <span data-mol-id="at-extra">extra</span>
      </AdminTable>
    )).outerHTML
    expect(composed).toBe(plain.replace(/<\/div>$/, `${EXTRA}</div>`))
  })

  it('merges AdminTable className onto the root element', () => {
    const plain = [
      ...renderRoot(() => <AdminTable rows={rows} columns={columns} rowKey={(r) => r.id} />)
        .classList,
    ]
    const merged = [
      ...renderRoot(() => (
        <AdminTable rows={rows} columns={columns} rowKey={(r) => r.id} className="parity-cls" />
      )).classList,
    ]
    expect(plain.length).toBeGreaterThan(0)
    expect(plain).not.toContain('parity-cls')
    expect(merged).toEqual([...plain, 'parity-cls'])
  })

  it('renders AdminTableRowActions children inside the wrapper, after the trigger button', () => {
    const plain = renderRoot(() => (
      <AdminTableRowActions row={rows[0]!} actions={actions} />
    )).outerHTML
    const composed = renderRoot(() => (
      <AdminTableRowActions row={rows[0]!} actions={actions}>
        <span data-mol-id="at-extra">extra</span>
      </AdminTableRowActions>
    )).outerHTML
    expect(composed).toBe(plain.replace(/<\/div>$/, `${EXTRA}</div>`))
  })

  it('merges AdminTableRowActions className onto the root element', () => {
    const plain = [
      ...renderRoot(() => <AdminTableRowActions row={rows[0]!} actions={actions} />).classList,
    ]
    const merged = [
      ...renderRoot(() => (
        <AdminTableRowActions row={rows[0]!} actions={actions} className="parity-cls" />
      )).classList,
    ]
    expect(plain.length).toBeGreaterThan(0)
    expect(plain).not.toContain('parity-cls')
    expect(merged).toEqual([...plain, 'parity-cls'])
  })
})
