/**
 * Verifies the `QueryContent` error and retry contract across:
 * 1. Portable 1-arg `error={(err) => <LoadErrorBanner message={err.message} onRetry={query.refetch} />}`
 *    with a real error-to-retry interaction.
 * 2. 2-arg `error={(err, retry) => <LoadErrorBanner message={err.message} onRetry={retry} />}`
 *    bound to the exact query's `refetch`.
 * 3. Safe fallback when `query.refetch` (or `query.error`) is absent on synthetic query state.
 * 4. Clean consumer TypeScript declaration and runtime consistency against the built `dist/` artifact.
 * 5. Portable documentation in `src/index.ts`, `src/types.ts`, and `src/query-content.tsx` with zero em-dashes.
 *
 * @module
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { act, createElement as h } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import ts from 'typescript'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { resetQueryClient, setProvider } from '@molecule/app-query'
import { provider as memoryProvider } from '@molecule/app-query-memory'

import { QueryContent } from '../query-content.js'
import { useQuery } from '../useQuery.js'

const PKG_ROOT = join(__dirname, '../..')

function LoadErrorBanner({ message, onRetry }: { message: string; onRetry?: () => unknown }) {
  return h(
    'div',
    { role: 'alert', 'data-banner': 'error' },
    h('p', { 'data-error-message': 'true' }, message),
    onRetry
      ? h(
          'button',
          { type: 'button', 'data-retry-button': 'true', onClick: () => void onRetry() },
          'Retry',
        )
      : null,
  )
}

beforeAll(() => setProvider(memoryProvider))
beforeEach(() => resetQueryClient())

let root: Root | undefined
let host: HTMLDivElement

function mount(component: () => ReturnType<typeof h>): void {
  host = document.createElement('div')
  root = createRoot(host)
  act(() => root!.render(h(component)))
}

afterEach(() => {
  if (root) act(() => root!.unmount())
  root = undefined
})

const flush = async (): Promise<void> => {
  for (let i = 0; i < 4; i += 1) await act(async () => {})
}

describe('QueryContent error and retry contract', () => {
  it('supports the portable 1-arg error callback with query.refetch through a real error-to-retry recovery', async () => {
    let attempt = 0
    const fetchItems = vi.fn(async () => {
      attempt += 1
      if (attempt === 1) throw new Error('Inventory API offline')
      return [{ id: 'item-1', label: 'Sensor A' }]
    })

    function InventoryPage() {
      const query = useQuery({ key: ['inventory', 'portable'], fetch: fetchItems })
      return h(QueryContent<Array<{ id: string; label: string }>>, {
        query,
        pending: h('p', { role: 'status' }, 'Loading...'),
        error: (err) => h(LoadErrorBanner, { message: err.message, onRetry: query.refetch }),
        children: (items) =>
          h(
            'ul',
            { 'data-loaded': 'true' },
            items.map((item) => h('li', { key: item.id }, item.label)),
          ),
      })
    }

    mount(InventoryPage)
    await flush()

    // Error state renders LoadErrorBanner with exact error message; loaded branch stays unmounted.
    expect(host.querySelector('[data-loaded]')).toBeNull()
    expect(host.querySelector('[data-error-message]')?.textContent).toBe('Inventory API offline')
    expect(fetchItems).toHaveBeenCalledTimes(1)

    // Clicking retry invokes query.refetch() and transitions cleanly to loaded data.
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-retry-button]')!.click()
    })
    await flush()

    expect(fetchItems).toHaveBeenCalledTimes(2)
    expect(host.querySelector('[data-banner="error"]')).toBeNull()
    expect(host.querySelector('[data-loaded] li')?.textContent).toBe('Sensor A')
  })

  it('supports the 2-arg (err, retry) callback bound to the exact query through a real error-to-retry recovery', async () => {
    let attempt = 0
    const fetchOrders = vi.fn(async () => {
      attempt += 1
      if (attempt === 1) throw new Error('Orders service timed out')
      return [{ id: 'ord-9', total: 42 }]
    })
    const fetchStats = vi.fn(async () => ({ open: 3 }))

    function OrdersDashboard() {
      const orders = useQuery({ key: ['orders', 'two-arg'], fetch: fetchOrders })
      const stats = useQuery({ key: ['stats', 'two-arg'], fetch: fetchStats })
      return h(
        'section',
        {},
        h(QueryContent<{ open: number }>, {
          query: stats,
          children: (s) => h('p', { 'data-stats': 'true' }, `Open ${s.open}`),
        }),
        h(QueryContent<Array<{ id: string; total: number }>>, {
          query: orders,
          pending: h('p', { role: 'status' }, 'Loading orders...'),
          error: (err, retry) => h(LoadErrorBanner, { message: err.message, onRetry: retry }),
          children: (rows) =>
            h(
              'ul',
              { 'data-orders': 'true' },
              rows.map((row) => h('li', { key: row.id }, `${row.id}:${row.total}`)),
            ),
        }),
      )
    }

    mount(OrdersDashboard)
    await flush()

    expect(host.querySelector('[data-stats]')?.textContent).toBe('Open 3')
    expect(host.querySelector('[data-orders]')).toBeNull()
    expect(host.querySelector('[data-error-message]')?.textContent).toBe('Orders service timed out')
    expect(fetchOrders).toHaveBeenCalledTimes(1)
    expect(fetchStats).toHaveBeenCalledTimes(1)

    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-retry-button]')!.click()
    })
    await flush()

    expect(fetchOrders).toHaveBeenCalledTimes(2)
    expect(fetchStats).toHaveBeenCalledTimes(1)
    expect(host.querySelector('[data-banner="error"]')).toBeNull()
    expect(host.querySelector('[data-orders] li')?.textContent).toBe('ord-9:42')
  })

  it('handles missing refetch and missing error safely on synthetic query state', () => {
    const err = new Error('Offline without refetch')
    const oneArg = vi.fn((e: Error) => h(LoadErrorBanner, { message: e.message }))
    mount(() =>
      h(QueryContent<string>, {
        query: { data: undefined, status: 'error', error: err },
        error: oneArg,
        children: (value) => h('p', {}, value),
      }),
    )
    expect(oneArg).toHaveBeenCalledExactlyOnceWith(err)
    expect(host.querySelector('[data-error-message]')?.textContent).toBe('Offline without refetch')
    expect(host.querySelector('[data-retry-button]')).toBeNull()

    const twoArg = vi.fn((e: Error, retry?: () => Promise<unknown>) =>
      h(
        'div',
        { role: 'alert' },
        h('span', { 'data-msg': 'true' }, e.message),
        h('button', { type: 'button', onClick: () => void retry?.() }, 'Safe retry'),
      ),
    )
    act(() =>
      root!.render(
        h(QueryContent<string>, {
          query: { data: undefined, status: 'error', error: undefined },
          error: twoArg,
          children: (value) => h('p', {}, value),
        }),
      ),
    )
    expect(twoArg).toHaveBeenCalledTimes(1)
    expect(twoArg.mock.calls[0]).toHaveLength(1)
    expect(twoArg.mock.calls[0]?.[0]).toBeInstanceOf(Error)
    expect(() => {
      act(() => host.querySelector('button')!.click())
    }).not.toThrow()
  })

  it(
    'maintains exact declaration and runtime consistency on the built dist artifact for both 1-arg and 2-arg consumers',
    { timeout: 30_000 },
    async () => {
      const distDts = join(PKG_ROOT, 'dist', 'index.d.ts')
      const distJs = join(PKG_ROOT, 'dist', 'index.js')
      expect(existsSync(distDts)).toBe(true)
      expect(existsSync(distJs)).toBe(true)

      const dir = mkdtempSync(join(tmpdir(), 'query-react-consumer-'))
      try {
        const consumerFile = join(dir, 'consumer.tsx')
        const distImport = JSON.stringify(join(PKG_ROOT, 'dist', 'index.js'))
        writeFileSync(
          consumerFile,
          `
import type { ReactNode } from 'react'
import { QueryContent, useQuery } from ${distImport}

function LoadErrorBanner({ message, onRetry }: { message: string; onRetry?: () => unknown }): ReactNode {
  return <div role="alert">{message}<button type="button" onClick={() => void onRetry?.()}>Retry</button></div>
}

export function PortableConsumer() {
  const query = useQuery<string[]>({ key: ['portable'], fetch: async () => ['ok'] })
  return (
    <QueryContent
      query={query}
      error={(err) => <LoadErrorBanner message={err.message} onRetry={query.refetch} />}
    >
      {(rows) => <ul>{rows.map((r) => <li key={r}>{r}</li>)}</ul>}
    </QueryContent>
  )
}

export function TwoArgConsumer() {
  const query = useQuery<string[]>({ key: ['two-arg'], fetch: async () => ['ok'] })
  return (
    <QueryContent
      query={query}
      error={(err, retry) => <LoadErrorBanner message={err.message} onRetry={retry} />}
    >
      {(rows) => <ul>{rows.map((r) => <li key={r}>{r}</li>)}</ul>}
    </QueryContent>
  )
}

export function MissingRefetchConsumer() {
  return (
    <QueryContent<string>
      query={{ data: undefined, status: 'error', error: new Error('Down') }}
      error={(err, retry) => <LoadErrorBanner message={err.message} onRetry={retry} />}
    >
      {(value) => <p>{value}</p>}
    </QueryContent>
  )
}
`,
          'utf8',
        )

        const program = ts.createProgram([consumerFile], {
          target: ts.ScriptTarget.ES2022,
          module: ts.ModuleKind.NodeNext,
          moduleResolution: ts.ModuleResolutionKind.NodeNext,
          jsx: ts.JsxEmit.ReactJSX,
          strict: true,
          noEmit: true,
          skipLibCheck: true,
          typeRoots: [
            join(PKG_ROOT, 'node_modules', '@types'),
            join(PKG_ROOT, '../../../../node_modules/@types'),
          ],
        })
        const diagnostics = ts.getPreEmitDiagnostics(program).map((d) => ({
          code: d.code,
          message: ts.flattenDiagnosticMessageText(d.messageText, '\n'),
        }))
        expect(diagnostics).toEqual([])
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }

      // Runtime consistency on the compiled dist/index.js module.
      const built = (await import(pathToFileURL(distJs).href)) as {
        QueryContent: typeof QueryContent
      }
      const refetch = vi.fn(async () => ({ data: 'recovered', status: 'success' as const }))
      const err = new Error('Built artifact check')
      const spy = vi.fn((e: Error, retry?: () => Promise<unknown>) =>
        h('button', { type: 'button', onClick: () => void retry?.() }, e.message),
      )

      mount(() =>
        h(built.QueryContent<string>, {
          query: { data: undefined, status: 'error', error: err, refetch },
          error: spy,
          children: (val) => h('p', {}, val),
        }),
      )
      expect(spy).toHaveBeenCalledTimes(1)
      expect(spy.mock.calls[0]?.[0]).toBe(err)
      expect(typeof spy.mock.calls[0]?.[1]).toBe('function')
      act(() => host.querySelector('button')!.click())
      expect(refetch).toHaveBeenCalledTimes(1)
    },
  )

  it('documents the portable 1-arg pattern and optional retry argument cleanly without em-dashes', () => {
    for (const rel of ['src/index.ts', 'src/types.ts', 'src/query-content.tsx']) {
      const content = readFileSync(join(PKG_ROOT, rel), 'utf8')
      expect(content.includes('\u2014')).toBe(false)
      expect(content).toContain('onRetry={query.refetch}')
      expect(content).toContain('retry')
    }
  })
})
