// @vitest-environment jsdom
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
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { For, type JSX, Show } from 'solid-js'
import ts from 'typescript'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { resetQueryClient, setProvider } from '@molecule/app-query'
import { provider as memoryProvider } from '@molecule/app-query-memory'

import { QueryContent } from '../query-content.jsx'
import { useQuery } from '../use-query.js'
import { mountComponent, settle, unmountAll } from './helpers.jsx'

const PKG_ROOT = join(import.meta.dirname, '../..')

function LoadErrorBanner(props: { message: string; onRetry?: () => unknown }): JSX.Element {
  return (
    <div role="alert" data-banner="error">
      <p data-error-message="true">{props.message}</p>
      <Show when={props.onRetry}>
        {(retry) => (
          <button type="button" data-retry-button="true" onClick={() => void retry()()}>
            Retry
          </button>
        )}
      </Show>
    </div>
  )
}

beforeAll(() => setProvider(memoryProvider))
beforeEach(() => resetQueryClient())
afterEach(async () => {
  await unmountAll()
})

describe('QueryContent error and retry contract', () => {
  it('supports the portable 1-arg error callback with query.refetch through a real error-to-retry recovery', async () => {
    let attempt = 0
    const fetchItems = vi.fn(async () => {
      attempt += 1
      if (attempt === 1) throw new Error('Inventory API offline')
      return [{ id: 'item-1', label: 'Sensor A' }]
    })

    function InventoryPage(): JSX.Element {
      const query = useQuery<Array<{ id: string; label: string }>>({
        key: ['inventory', 'portable'],
        fetch: fetchItems,
      })
      return (
        <QueryContent<Array<{ id: string; label: string }>>
          query={query}
          pending={<p role="status">Loading...</p>}
          error={(err) => <LoadErrorBanner message={err.message} onRetry={query.refetch} />}
        >
          {(items) => (
            <ul data-loaded="true">
              <For each={items()}>{(item) => <li>{item.label}</li>}</For>
            </ul>
          )}
        </QueryContent>
      )
    }

    const mounted = mountComponent(InventoryPage)
    await settle()

    // Error state renders LoadErrorBanner with exact error message; loaded branch stays unmounted.
    expect(mounted.host.querySelector('[data-loaded]')).toBeNull()
    expect(mounted.host.querySelector('[data-error-message]')?.textContent).toBe(
      'Inventory API offline',
    )
    expect(fetchItems).toHaveBeenCalledTimes(1)

    // Clicking retry invokes query.refetch() and transitions cleanly to loaded data.
    mounted.host.querySelector<HTMLButtonElement>('[data-retry-button]')!.click()
    await settle()

    expect(fetchItems).toHaveBeenCalledTimes(2)
    expect(mounted.host.querySelector('[data-banner="error"]')).toBeNull()
    expect(mounted.host.querySelector('[data-loaded] li')?.textContent).toBe('Sensor A')
  })

  it('supports the 2-arg (err, retry) callback bound to the exact query through a real error-to-retry recovery', async () => {
    let attempt = 0
    const fetchOrders = vi.fn(async () => {
      attempt += 1
      if (attempt === 1) throw new Error('Orders service timed out')
      return [{ id: 'ord-9', total: 42 }]
    })
    const fetchStats = vi.fn(async () => ({ open: 3 }))

    function OrdersDashboard(): JSX.Element {
      const orders = useQuery<Array<{ id: string; total: number }>>({
        key: ['orders', 'two-arg'],
        fetch: fetchOrders,
      })
      const stats = useQuery<{ open: number }>({
        key: ['stats', 'two-arg'],
        fetch: fetchStats,
      })
      return (
        <section>
          <QueryContent<{ open: number }> query={stats}>
            {(s) => <p data-stats="true">Open {s().open}</p>}
          </QueryContent>
          <QueryContent<Array<{ id: string; total: number }>>
            query={orders}
            pending={<p role="status">Loading orders...</p>}
            error={(err, retry) => <LoadErrorBanner message={err.message} onRetry={retry} />}
          >
            {(rows) => (
              <ul data-orders="true">
                <For each={rows()}>
                  {(row) => (
                    <li>
                      {row.id}:{row.total}
                    </li>
                  )}
                </For>
              </ul>
            )}
          </QueryContent>
        </section>
      )
    }

    const mounted = mountComponent(OrdersDashboard)
    await settle()

    expect(mounted.host.querySelector('[data-stats]')?.textContent).toBe('Open 3')
    expect(mounted.host.querySelector('[data-orders]')).toBeNull()
    expect(mounted.host.querySelector('[data-error-message]')?.textContent).toBe(
      'Orders service timed out',
    )
    expect(fetchOrders).toHaveBeenCalledTimes(1)
    expect(fetchStats).toHaveBeenCalledTimes(1)

    mounted.host.querySelector<HTMLButtonElement>('[data-retry-button]')!.click()
    await settle()

    expect(fetchOrders).toHaveBeenCalledTimes(2)
    expect(fetchStats).toHaveBeenCalledTimes(1)
    expect(mounted.host.querySelector('[data-banner="error"]')).toBeNull()
    expect(mounted.host.querySelector('[data-orders] li')?.textContent).toBe('ord-9:42')
  })

  it('handles missing refetch and missing error safely on synthetic query state', async () => {
    const err = new Error('Offline without refetch')
    const oneArg = vi.fn((e: Error) => <LoadErrorBanner message={e.message} />)
    const mounted = mountComponent(() => (
      <QueryContent<string> query={{ data: undefined, status: 'error', error: err }} error={oneArg}>
        {(value) => <p>{value()}</p>}
      </QueryContent>
    ))
    await settle()

    expect(oneArg).toHaveBeenCalledExactlyOnceWith(err)
    expect(mounted.host.querySelector('[data-error-message]')?.textContent).toBe(
      'Offline without refetch',
    )
    expect(mounted.host.querySelector('[data-retry-button]')).toBeNull()

    const twoArg = vi.fn((e: Error, retry?: () => Promise<unknown>) => (
      <div role="alert">
        <span data-msg="true">{e.message}</span>
        <button type="button" onClick={() => void retry?.()}>
          Safe retry
        </button>
      </div>
    ))
    const secondMounted = mountComponent(() => (
      <QueryContent<string>
        query={{ data: undefined, status: 'error', error: undefined }}
        error={twoArg}
      >
        {(value) => <p>{value()}</p>}
      </QueryContent>
    ))
    await settle()

    expect(twoArg).toHaveBeenCalledTimes(1)
    expect(twoArg.mock.calls[0]).toHaveLength(1)
    expect(twoArg.mock.calls[0]?.[0]).toBeInstanceOf(Error)
    expect(() => {
      secondMounted.host.querySelector('button')!.click()
    }).not.toThrow()
  })

  it(
    'maintains exact declaration and runtime consistency on the built dist artifact for both 1-arg and 2-arg consumers',
    { timeout: 30_000 },
    async () => {
      const distDts = join(PKG_ROOT, 'dist', 'index.d.ts')
      const distJs = join(PKG_ROOT, 'dist', 'index.js')
      const distComponent = join(PKG_ROOT, 'dist', 'query-content.jsx')
      expect(existsSync(distDts)).toBe(true)
      expect(existsSync(distJs)).toBe(true)
      expect(existsSync(distComponent)).toBe(true)

      const consumerFile = join(PKG_ROOT, '__error-retry-consumer__.tsx')
      const consumerSource = `
import { For, type JSX } from 'solid-js'
import { QueryContent, type QueryContentErrorRetry, useQuery } from './dist/index.js'

function LoadErrorBanner(props: { message: string; onRetry?: QueryContentErrorRetry }): JSX.Element {
  return (
    <div role="alert">
      {props.message}
      <button type="button" onClick={() => void props.onRetry?.()}>Retry</button>
    </div>
  )
}

export function PortableConsumer(): JSX.Element {
  const query = useQuery<string[]>({ key: ['portable'], fetch: async () => ['ok'] })
  return (
    <QueryContent
      query={query}
      error={(err) => <LoadErrorBanner message={err.message} onRetry={query.refetch} />}
    >
      {(rows) => <ul><For each={rows()}>{(r) => <li>{r}</li>}</For></ul>}
    </QueryContent>
  )
}

export function TwoArgConsumer(): JSX.Element {
  const query = useQuery<string[]>({ key: ['two-arg'], fetch: async () => ['ok'] })
  return (
    <QueryContent
      query={query}
      error={(err, retry) => <LoadErrorBanner message={err.message} onRetry={retry} />}
    >
      {(rows) => <ul><For each={rows()}>{(r) => <li>{r}</li>}</For></ul>}
    </QueryContent>
  )
}

export function MissingRefetchConsumer(): JSX.Element {
  return (
    <QueryContent<string>
      query={{ data: undefined, status: 'error', error: new Error('Down') }}
      error={(err, retry) => <LoadErrorBanner message={err.message} onRetry={retry} />}
    >
      {(value) => <p>{value()}</p>}
    </QueryContent>
  )
}
`
      const options: ts.CompilerOptions = {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.NodeNext,
        moduleResolution: ts.ModuleResolutionKind.NodeNext,
        jsx: ts.JsxEmit.Preserve,
        jsxImportSource: 'solid-js',
        strict: true,
        noEmit: true,
        skipLibCheck: true,
        types: [],
      }
      const host = ts.createCompilerHost(options)
      const getSourceFile = host.getSourceFile.bind(host)
      host.getSourceFile = (path, languageVersion, onError, shouldCreateNewSourceFile) =>
        path === consumerFile
          ? ts.createSourceFile(path, consumerSource, languageVersion, true, ts.ScriptKind.TSX)
          : getSourceFile(path, languageVersion, onError, shouldCreateNewSourceFile)
      const diagnostics = ts.getPreEmitDiagnostics(ts.createProgram([consumerFile], options, host))
      expect(
        diagnostics.map((d) => ({
          code: d.code,
          message: ts.flattenDiagnosticMessageText(d.messageText, '\n'),
        })),
      ).toEqual([])

      // Runtime consistency on the compiled dist/index.js + dist/query-content.jsx module.
      const built = (await import('../../dist/index.js')) as {
        QueryContent: typeof QueryContent
      }
      const refetch = vi.fn(async () => ({ data: 'recovered', status: 'success' as const }))
      const err = new Error('Built artifact check')
      const spy = vi.fn((e: Error, retry?: () => Promise<unknown>) => (
        <button type="button" onClick={() => void retry?.()}>
          {e.message}
        </button>
      ))

      const mountedWithRefetch = mountComponent(() => (
        <built.QueryContent<string>
          query={{ data: undefined, status: 'error', error: err, refetch }}
          error={spy}
        >
          {(val) => <p>{val()}</p>}
        </built.QueryContent>
      ))
      await settle()
      expect(spy).toHaveBeenCalledTimes(1)
      expect(spy.mock.calls[0]?.[0]).toBe(err)
      expect(typeof spy.mock.calls[0]?.[1]).toBe('function')
      mountedWithRefetch.host.querySelector('button')!.click()
      expect(refetch).toHaveBeenCalledTimes(1)

      const withoutRefetchSpy = vi.fn((e: Error, retry?: () => Promise<unknown>) => (
        <p role="alert">
          {e.message}:{String(retry)}
        </p>
      ))
      mountComponent(() => (
        <built.QueryContent<string>
          query={{ data: undefined, status: 'error', error: err }}
          error={withoutRefetchSpy}
        >
          {(val) => <p>{val()}</p>}
        </built.QueryContent>
      ))
      await settle()
      expect(withoutRefetchSpy).toHaveBeenCalledExactlyOnceWith(err)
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
