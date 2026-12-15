// @vitest-environment jsdom
/**
 * Composability of `AdminTable` and `AdminTableRowActions`: `children`
 * rendering and `className` merging.
 * Port of `@molecule/app-admin-table-react/src/__tests__/composability.test.tsx`.
 *
 * @module
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApp, defineComponent, h, type VNodeChild } from 'vue'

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

vi.mock('@molecule/app-ui-vue', async (importOriginal) => {
  const { defineComponent: defComp, h: createVNode } = await import('vue')
  return {
    ...(await importOriginal<Record<string, unknown>>()),
    Button: defComp({
      name: 'MButton',
      inheritAttrs: false,
      props: { variant: String, size: String, onClick: Function },
      setup(props, { attrs, slots }) {
        return () =>
          createVNode(
            'button',
            {
              ...attrs,
              onClick: (event: MouseEvent) => (props.onClick as (e: MouseEvent) => void)?.(event),
            },
            slots.default?.(),
          )
      },
    }),
  }
})

const { AdminTable } = await import('../AdminTable.js')
const { AdminTableRowActions } = await import('../AdminTableRowActions.js')

interface Row {
  id: string
  name: string
}

const rows: Row[] = [{ id: 'a', name: 'Alpha' }]
const columns = [{ id: 'name', header: 'Name', render: (r: Row) => r.name }]
const actions = [{ label: 'Edit', onSelect: () => {} }]
const EXTRA = '<span data-mol-id="at-extra">extra</span>'

const mounted: Array<() => void> = []

afterEach(() => {
  for (const dispose of mounted.splice(0)) dispose()
  document.body.innerHTML = ''
})

const stripComments = (markup: string): string => markup.replace(/<!--[\s\S]*?-->/g, '')

function renderRoot(
  component: unknown,
  props: Record<string, unknown>,
  slots?: Record<string, () => VNodeChild[]>,
): HTMLElement {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const app = createApp(defineComponent({ render: () => h(component as never, props, slots) }))
  app.mount(host)
  mounted.push(() => {
    app.unmount()
    host.remove()
  })
  return host.firstElementChild as HTMLElement
}

describe('AdminTable composability', () => {
  it('renders AdminTable children inside the card, below the table and footer', () => {
    const plain = stripComments(
      renderRoot(AdminTable, {
        rows,
        columns,
        rowKey: (r: Row) => r.id,
        footer: h('div', { 'data-footer': '' }, 'Footer'),
      }).outerHTML,
    )
    const composed = stripComments(
      renderRoot(
        AdminTable,
        {
          rows,
          columns,
          rowKey: (r: Row) => r.id,
          footer: h('div', { 'data-footer': '' }, 'Footer'),
        },
        { default: () => [h('span', { 'data-mol-id': 'at-extra' }, 'extra')] },
      ).outerHTML,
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
      renderRoot(
        AdminTableRowActions,
        { row: rows[0]!, actions },
        { default: () => [h('span', { 'data-mol-id': 'at-extra' }, 'extra')] },
      ).outerHTML,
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
