// @vitest-environment jsdom
/**
 * Verifies the `QueryContent` error and retry contract across:
 * 1. Portable 1-arg `error: (err) => h(LoadErrorBanner, { message: err.message, onRetry: query.value.refetch })`
 *    with a real error-to-retry interaction.
 * 2. 2-arg `error: (err, retry) => h(LoadErrorBanner, { message: err.message, onRetry: retry })`
 *    bound to the exact query's `refetch`.
 * 3. Safe fallback when `query.refetch` (or `query.error`) is absent on synthetic query state.
 * 4. Clean consumer TypeScript declaration and runtime consistency against the built `dist/` artifact.
 * 5. Portable documentation in `src/index.ts`, `src/types.ts`, and `src/query-content.ts` with zero em-dashes.
 *
 * @module
 */
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import ts from 'typescript'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { defineComponent, h, nextTick, type PropType, shallowRef } from 'vue'

import { resetQueryClient, setProvider } from '@molecule/app-query'
import { provider as memoryProvider } from '@molecule/app-query-memory'

import { QueryContent } from '../query-content.js'
import type { QueryContentProps } from '../types.js'
import { useQuery } from '../useQuery.js'
import { mountApp, mountComponent, settle, unmountAll } from './helpers.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const PKG_ROOT = join(HERE, '../..')

const LoadErrorBanner = defineComponent({
  props: {
    message: { type: String, required: true },
    onRetry: { type: Function as PropType<() => unknown>, default: undefined },
  },
  setup(props) {
    return () =>
      h('div', { role: 'alert', 'data-banner': 'error' }, [
        h('p', { 'data-error-message': 'true' }, props.message),
        props.onRetry
          ? h(
              'button',
              {
                type: 'button',
                'data-retry-button': 'true',
                onClick: () => void props.onRetry?.(),
              },
              'Retry',
            )
          : null,
      ])
  },
})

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

    const page = mountApp(() => {
      const query = useQuery<Array<{ id: string; label: string }>>({
        key: ['inventory', 'portable'],
        fetch: fetchItems,
      })
      return () =>
        h(QueryContent<Array<{ id: string; label: string }>>, {
          query: query.value,
          pending: h('p', { role: 'status' }, 'Loading...'),
          error: (err) =>
            h(LoadErrorBanner, { message: err.message, onRetry: query.value.refetch }),
          children: (items) =>
            h(
              'ul',
              { 'data-loaded': 'true' },
              items.map((item) => h('li', { key: item.id }, item.label)),
            ),
        })
    })

    await settle()

    // Error state renders LoadErrorBanner with exact error message; loaded branch stays unmounted.
    expect(page.host.querySelector('[data-loaded]')).toBeNull()
    expect(page.host.querySelector('[data-error-message]')?.textContent).toBe(
      'Inventory API offline',
    )
    expect(fetchItems).toHaveBeenCalledTimes(1)

    // Clicking retry invokes query.refetch() and transitions cleanly to loaded data.
    page.host.querySelector<HTMLButtonElement>('[data-retry-button]')!.click()
    await settle()

    expect(fetchItems).toHaveBeenCalledTimes(2)
    expect(page.host.querySelector('[data-banner="error"]')).toBeNull()
    expect(page.host.querySelector('[data-loaded] li')?.textContent).toBe('Sensor A')
  })

  it('supports the 2-arg (err, retry) callback bound to the exact query through a real error-to-retry recovery', async () => {
    let attempt = 0
    const fetchOrders = vi.fn(async () => {
      attempt += 1
      if (attempt === 1) throw new Error('Orders service timed out')
      return [{ id: 'ord-9', total: 42 }]
    })
    const fetchStats = vi.fn(async () => ({ open: 3 }))

    const page = mountApp(() => {
      const orders = useQuery<Array<{ id: string; total: number }>>({
        key: ['orders', 'two-arg'],
        fetch: fetchOrders,
      })
      const stats = useQuery<{ open: number }>({
        key: ['stats', 'two-arg'],
        fetch: fetchStats,
      })
      return () =>
        h('section', {}, [
          h(QueryContent<{ open: number }>, {
            query: stats.value,
            children: (s) => h('p', { 'data-stats': 'true' }, `Open ${s.open}`),
          }),
          h(QueryContent<Array<{ id: string; total: number }>>, {
            query: orders.value,
            pending: h('p', { role: 'status' }, 'Loading orders...'),
            error: (err, retry) => h(LoadErrorBanner, { message: err.message, onRetry: retry }),
            children: (rows) =>
              h(
                'ul',
                { 'data-orders': 'true' },
                rows.map((row) => h('li', { key: row.id }, `${row.id}:${row.total}`)),
              ),
          }),
        ])
    })

    await settle()

    expect(page.host.querySelector('[data-stats]')?.textContent).toBe('Open 3')
    expect(page.host.querySelector('[data-orders]')).toBeNull()
    expect(page.host.querySelector('[data-error-message]')?.textContent).toBe(
      'Orders service timed out',
    )
    expect(fetchOrders).toHaveBeenCalledTimes(1)
    expect(fetchStats).toHaveBeenCalledTimes(1)

    page.host.querySelector<HTMLButtonElement>('[data-retry-button]')!.click()
    await settle()

    expect(fetchOrders).toHaveBeenCalledTimes(2)
    expect(fetchStats).toHaveBeenCalledTimes(1)
    expect(page.host.querySelector('[data-banner="error"]')).toBeNull()
    expect(page.host.querySelector('[data-orders] li')?.textContent).toBe('ord-9:42')
  })

  it('handles missing refetch and missing error safely on synthetic query state', async () => {
    const err = new Error('Offline without refetch')
    const oneArg = vi.fn((e: Error) => h(LoadErrorBanner, { message: e.message }))
    const twoArg = vi.fn((e: Error, retry?: () => Promise<unknown>) =>
      h('div', { role: 'alert' }, [
        h('span', { 'data-msg': 'true' }, e.message),
        h('button', { type: 'button', onClick: () => void retry?.() }, 'Safe retry'),
      ]),
    )

    const currentQuery = shallowRef<QueryContentProps<string>['query']>({
      data: undefined,
      status: 'error',
      error: err,
    })
    const useTwoArg = shallowRef(false)

    const page = mountApp(
      () => () =>
        h(QueryContent<string>, {
          query: currentQuery.value,
          error: useTwoArg.value ? twoArg : oneArg,
          children: (value) => h('p', {}, value),
        }),
    )
    expect(oneArg).toHaveBeenCalledExactlyOnceWith(err)
    expect(page.host.querySelector('[data-error-message]')?.textContent).toBe(
      'Offline without refetch',
    )
    expect(page.host.querySelector('[data-retry-button]')).toBeNull()

    currentQuery.value = { data: undefined, status: 'error', error: undefined }
    useTwoArg.value = true
    await nextTick()

    expect(twoArg).toHaveBeenCalledTimes(1)
    expect(twoArg.mock.calls[0]).toHaveLength(1)
    expect(twoArg.mock.calls[0]?.[0]).toBeInstanceOf(Error)
    expect(() => {
      page.host.querySelector('button')!.click()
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

      const consumerFile = join(PKG_ROOT, '__error-retry-consumer__.ts')
      const consumerSource = `
import { defineComponent, h, type PropType } from 'vue'
import { QueryContent, type QueryContentErrorRetry, useQuery } from './dist/index.js'

const LoadErrorBanner = defineComponent({
  props: {
    message: { type: String, required: true },
    onRetry: { type: Function as PropType<QueryContentErrorRetry>, default: undefined },
  },
  setup(props) {
    return () =>
      h('div', { role: 'alert' }, [
        props.message,
        h('button', { type: 'button', onClick: () => void props.onRetry?.() }, 'Retry'),
      ])
  },
})

export const PortableConsumer = defineComponent({
  setup() {
    const query = useQuery<string[]>({ key: ['portable'], fetch: async () => ['ok'] })
    return () =>
      h(QueryContent<string[]>, {
        query: query.value,
        error: (err) => h(LoadErrorBanner, { message: err.message, onRetry: query.value.refetch }),
        children: (rows) => h('ul', {}, rows.map((r) => h('li', { key: r }, r))),
      })
  },
})

export const TwoArgConsumer = defineComponent({
  setup() {
    const query = useQuery<string[]>({ key: ['two-arg'], fetch: async () => ['ok'] })
    return () =>
      h(QueryContent<string[]>, {
        query: query.value,
        error: (err, retry) => h(LoadErrorBanner, { message: err.message, onRetry: retry }),
        children: (rows) => h('ul', {}, rows.map((r) => h('li', { key: r }, r))),
      })
  },
})

export const MissingRefetchConsumer = defineComponent({
  setup() {
    return () =>
      h(QueryContent<string>, {
        query: { data: undefined, status: 'error', error: new Error('Down') },
        error: (err, retry) => h(LoadErrorBanner, { message: err.message, onRetry: retry }),
        children: (value) => h('p', {}, value),
      })
  },
})
`
      const options: ts.CompilerOptions = {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.NodeNext,
        moduleResolution: ts.ModuleResolutionKind.NodeNext,
        strict: true,
        noEmit: true,
        skipLibCheck: true,
        types: [],
      }
      const host = ts.createCompilerHost(options)
      const getSourceFile = host.getSourceFile.bind(host)
      host.getSourceFile = (path, languageVersion, onError, shouldCreateNewSourceFile) =>
        path === consumerFile
          ? ts.createSourceFile(path, consumerSource, languageVersion, true, ts.ScriptKind.TS)
          : getSourceFile(path, languageVersion, onError, shouldCreateNewSourceFile)
      const diagnostics = ts.getPreEmitDiagnostics(ts.createProgram([consumerFile], options, host))
      expect(
        diagnostics.map((d) => ({
          code: d.code,
          message: ts.flattenDiagnosticMessageText(d.messageText, '\n'),
        })),
      ).toEqual([])

      // Runtime consistency on the compiled dist/index.js module.
      const built = (await import(pathToFileURL(distJs).href)) as {
        QueryContent: typeof QueryContent
      }
      const refetch = vi.fn(async () => ({ data: 'recovered', status: 'success' as const }))
      const err = new Error('Built artifact check')
      const spy = vi.fn((e: Error, retry?: () => Promise<unknown>) =>
        h('button', { type: 'button', onClick: () => void retry?.() }, e.message),
      )

      const mountedWithRefetch = mountComponent(() =>
        h(built.QueryContent<string>, {
          query: { data: undefined, status: 'error', error: err, refetch },
          error: spy,
          children: (val) => h('p', {}, val),
        }),
      )
      expect(spy).toHaveBeenCalledTimes(1)
      expect(spy.mock.calls[0]?.[0]).toBe(err)
      expect(typeof spy.mock.calls[0]?.[1]).toBe('function')
      mountedWithRefetch.host.querySelector('button')!.click()
      expect(refetch).toHaveBeenCalledTimes(1)

      const withoutRefetchSpy = vi.fn((e: Error, retry?: () => Promise<unknown>) =>
        h('p', { role: 'alert' }, `${e.message}:${String(retry)}`),
      )
      mountComponent(() =>
        h(built.QueryContent<string>, {
          query: { data: undefined, status: 'error', error: err },
          error: withoutRefetchSpy,
          children: (val) => h('p', {}, val),
        }),
      )
      expect(withoutRefetchSpy).toHaveBeenCalledExactlyOnceWith(err)
    },
  )

  it('documents the portable 1-arg pattern and optional retry argument cleanly without em-dashes', () => {
    for (const rel of ['src/index.ts', 'src/types.ts', 'src/query-content.ts']) {
      const content = readFileSync(join(PKG_ROOT, rel), 'utf8')
      expect(content.includes('\u2014')).toBe(false)
      expect(content).toContain('onRetry: query.value.refetch')
      expect(content).toContain('retry')
    }
  })
})
