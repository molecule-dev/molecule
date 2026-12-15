// @vitest-environment jsdom
/**
 * Composability of `AdminTable` and `AdminTableRowActions`: `children`
 * rendering and `className` merging.
 * Port of `@molecule/app-admin-table-react/src/__tests__/composability.test.tsx`.
 *
 * @module
 */

import { createRawSnippet, flushSync, mount, type Snippet, unmount } from 'svelte'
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

const { default: AdminTable } = await import('../AdminTable.svelte')
const { default: AdminTableRowActions } = await import('../AdminTableRowActions.svelte')

interface Row {
  id: string
  name: string
}

const rows: Row[] = [{ id: 'a', name: 'Alpha' }]
const cell = <Value>(render: (row: Value) => string): Snippet<[Value]> =>
  createRawSnippet<[Value]>((row) => ({ render: () => render(row()) }))
const columns = [{ id: 'name', header: 'Name', render: cell((r: Row) => r.name) }]
const actions = [{ label: 'Edit', onSelect: () => {} }]
const EXTRA = '<span data-mol-id="at-extra">extra</span>'

const raw = (markup: string): Snippet => createRawSnippet(() => ({ render: () => markup }))
const stripComments = (markup: string): string => markup.replace(/<!--[\s\S]*?-->/g, '')

const mounted: Array<ReturnType<typeof mount>> = []

afterEach(async () => {
  for (const instance of mounted.splice(0)) await unmount(instance)
  document.body.innerHTML = ''
})

function renderRoot(component: unknown, props: Record<string, unknown>): HTMLElement {
  const host = document.createElement('div')
  document.body.appendChild(host)
  mounted.push(mount(component as never, { target: host, props }))
  flushSync()
  return host.firstElementChild as HTMLElement
}

describe('AdminTable composability', () => {
  it('renders AdminTable children inside the card, below the table and footer', () => {
    const plain = stripComments(
      renderRoot(AdminTable, {
        rows,
        columns,
        rowKey: (r: Row) => r.id,
        footer: raw('<div data-footer="">Footer</div>'),
      }).outerHTML,
    )
    const composed = stripComments(
      renderRoot(AdminTable, {
        rows,
        columns,
        rowKey: (r: Row) => r.id,
        footer: raw('<div data-footer="">Footer</div>'),
        children: raw(EXTRA),
      }).outerHTML,
    )
    expect(composed).toBe(plain.replace(/<\/div>$/, `${EXTRA}</div>`))
  })

  it('merges AdminTable className onto the root element', () => {
    const plain = [...renderRoot(AdminTable, { rows, columns, rowKey: (r: Row) => r.id }).classList]
    const merged = [
      ...renderRoot(AdminTable, {
        rows,
        columns,
        rowKey: (r: Row) => r.id,
        className: 'parity-cls',
      }).classList,
    ]
    expect(plain.length).toBeGreaterThan(0)
    expect(plain).not.toContain('parity-cls')
    expect(merged).toEqual([...plain, 'parity-cls'])
  })

  it('renders AdminTableRowActions children inside the wrapper, after the trigger button', () => {
    const plain = stripComments(
      renderRoot(AdminTableRowActions, { row: rows[0]!, actions }).outerHTML,
    )
    const composed = stripComments(
      renderRoot(AdminTableRowActions, {
        row: rows[0]!,
        actions,
        children: raw(EXTRA),
      }).outerHTML,
    )
    expect(composed).toBe(plain.replace(/<\/div>$/, `${EXTRA}</div>`))
  })

  it('merges AdminTableRowActions className onto the root element', () => {
    const plain = [...renderRoot(AdminTableRowActions, { row: rows[0]!, actions }).classList]
    const merged = [
      ...renderRoot(AdminTableRowActions, {
        row: rows[0]!,
        actions,
        className: 'parity-cls',
      }).classList,
    ]
    expect(plain.length).toBeGreaterThan(0)
    expect(plain).not.toContain('parity-cls')
    expect(merged).toEqual([...plain, 'parity-cls'])
  })
})
