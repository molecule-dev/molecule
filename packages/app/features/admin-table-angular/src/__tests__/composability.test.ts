// @vitest-environment jsdom
/**
 * Composability of `AdminTable` and `AdminTableRowActions`: `children`
 * rendering and `className` merging.
 * Port of `@molecule/app-admin-table-react/src/__tests__/composability.test.tsx`.
 *
 * @module
 */

import '@angular/compiler'
import {
  type ApplicationRef,
  ChangeDetectionStrategy,
  Component,
  type ComponentRef,
  createComponent,
  provideZonelessChangeDetection,
  type Type,
} from '@angular/core'
import { createApplication } from '@angular/platform-browser'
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

const { AdminTable } = await import('../admin-table.component.js')
const { AdminTableRowActions } = await import('../admin-table-row-actions.component.js')

interface Row {
  id: string
  name: string
}

const rows: Row[] = [{ id: 'a', name: 'Alpha' }]
const rowKey = (r: Row): string => r.id
const actions = [{ label: 'Edit', onSelect: () => {} }]
const EXTRA = '<span data-mol-id="at-extra">extra</span>'

const stripComments = (markup: string): string => markup.replace(/<!--[\s\S]*?-->/g, '')

let hostCount = 0
const cleanups: Array<() => void> = []

afterEach(() => {
  for (const fn of cleanups.splice(0)) fn()
  document.body.innerHTML = ''
})

async function renderRoot(
  template: string,
  component: Type<unknown>,
  props: Record<string, unknown> = {},
): Promise<HTMLElement> {
  const Host = Component({
    selector: 'mol-at-comp-host',
    host: { 'data-spec-host': String(++hostCount) },
    standalone: true,
    imports: [component],
    changeDetection: ChangeDetectionStrategy.Eager,
    template,
  })(
    class SpecHost {
      p: Record<string, unknown> = props
    },
  )
  const appRef: ApplicationRef = await createApplication({
    providers: [provideZonelessChangeDetection()],
  })
  const ref: ComponentRef<{ p: Record<string, unknown> }> = createComponent(Host, {
    environmentInjector: appRef.injector,
  })
  const host = ref.location.nativeElement as HTMLElement
  document.body.appendChild(host)
  appRef.attachView(ref.hostView)
  appRef.tick()
  cleanups.push(() => {
    appRef.destroy()
    host.remove()
  })
  return host.firstElementChild as HTMLElement
}

describe('AdminTable composability', () => {
  it('renders AdminTable children inside the card, below the table and footer', async () => {
    const plain = stripComments(
      (
        await renderRoot(
          `<ng-template #nameCell let-row>{{ row.name }}</ng-template><div mol-admin-table [rows]="p['rows']" [columns]="[{ id: 'name', header: 'Name', render: nameCell }]" [rowKey]="p['rowKey']"><div slot="footer" data-footer="">Footer</div></div>`,
          AdminTable,
          { rows, rowKey },
        )
      ).outerHTML,
    )
    const composed = stripComments(
      (
        await renderRoot(
          `<ng-template #nameCell let-row>{{ row.name }}</ng-template><div mol-admin-table [rows]="p['rows']" [columns]="[{ id: 'name', header: 'Name', render: nameCell }]" [rowKey]="p['rowKey']"><div slot="footer" data-footer="">Footer</div>${EXTRA}</div>`,
          AdminTable,
          { rows, rowKey },
        )
      ).outerHTML,
    )
    expect(composed).toBe(plain.replace(/<\/div>$/, `${EXTRA}</div>`))
  })

  it('merges AdminTable className onto the root element', async () => {
    const plain = [
      ...(
        await renderRoot(
          `<ng-template #nameCell let-row>{{ row.name }}</ng-template><div mol-admin-table [rows]="p['rows']" [columns]="[{ id: 'name', header: 'Name', render: nameCell }]" [rowKey]="p['rowKey']"></div>`,
          AdminTable,
          { rows, rowKey },
        )
      ).classList,
    ]
    const merged = [
      ...(
        await renderRoot(
          `<ng-template #nameCell let-row>{{ row.name }}</ng-template><div mol-admin-table [rows]="p['rows']" [columns]="[{ id: 'name', header: 'Name', render: nameCell }]" [rowKey]="p['rowKey']" [className]="p['className']"></div>`,
          AdminTable,
          { rows, rowKey, className: 'parity-cls' },
        )
      ).classList,
    ]
    expect(plain.length).toBeGreaterThan(0)
    expect(plain).not.toContain('parity-cls')
    expect([...merged].sort()).toEqual([...plain, 'parity-cls'].sort())
  })

  it('renders AdminTableRowActions children inside the wrapper, after the trigger button', async () => {
    const plain = stripComments(
      (
        await renderRoot(
          `<div mol-admin-table-row-actions [row]="p['row']" [actions]="p['actions']"></div>`,
          AdminTableRowActions,
          { row: rows[0]!, actions },
        )
      ).outerHTML,
    )
    const composed = stripComments(
      (
        await renderRoot(
          `<div mol-admin-table-row-actions [row]="p['row']" [actions]="p['actions']">${EXTRA}</div>`,
          AdminTableRowActions,
          { row: rows[0]!, actions },
        )
      ).outerHTML,
    )
    expect(composed).toBe(plain.replace(/<\/div>$/, `${EXTRA}</div>`))
  })

  it('merges AdminTableRowActions className onto the root element', async () => {
    const plain = [
      ...(
        await renderRoot(
          `<div mol-admin-table-row-actions [row]="p['row']" [actions]="p['actions']"></div>`,
          AdminTableRowActions,
          { row: rows[0]!, actions },
        )
      ).classList,
    ]
    const merged = [
      ...(
        await renderRoot(
          `<div mol-admin-table-row-actions [row]="p['row']" [actions]="p['actions']" [className]="p['className']"></div>`,
          AdminTableRowActions,
          { row: rows[0]!, actions, className: 'parity-cls' },
        )
      ).classList,
    ]
    expect(plain.length).toBeGreaterThan(0)
    expect(plain).not.toContain('parity-cls')
    expect([...merged].sort()).toEqual([...plain, 'parity-cls'].sort())
  })
})
