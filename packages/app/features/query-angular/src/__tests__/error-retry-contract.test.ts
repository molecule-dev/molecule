// @vitest-environment jsdom
/**
 * Verifies the `QueryContent` error and retry contract across:
 * 1. Portable 1-arg `<ng-template #failed let-err>` passing `[onRetry]="query.refetch"`
 *    with a real error-to-retry interaction.
 * 2. 2-arg `<ng-template #failed let-err let-retry="retry">` (and `a1`) bound to the exact query's `refetch`.
 * 3. Safe fallback when `query.refetch` (or `query.error`) is absent on synthetic query state.
 * 4. Clean consumer TypeScript declaration and runtime consistency against the built `dist/` artifact.
 * 5. Portable documentation in `src/index.ts`, `src/types.ts`, and `src/query-content.component.ts` with zero em-dashes.
 *
 * @module
 */
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import '@angular/compiler'
import { ChangeDetectionStrategy, Component, type Type } from '@angular/core'
import ts from 'typescript'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { resetQueryClient, setProvider } from '@molecule/app-query'
import { provider as memoryProvider } from '@molecule/app-query-memory'

import { QueryContent, type QueryContentErrorRetry, useQuery } from '../index.js'
import { type ComponentMount, drain, hostOf, mountComponent } from './harness.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const PKG_ROOT = join(HERE, '../..')

class LoadErrorBannerComponent {
  message = ''
  onRetry?: () => unknown
  retry(): void {
    void this.onRetry?.()
  }
}

const LoadErrorBanner = Component({
  changeDetection: ChangeDetectionStrategy.Eager,
  selector: 'mol-test-load-error-banner',
  standalone: true,
  inputs: ['message', 'onRetry'],
  template: `
    <div role="alert" data-banner="error">
      <p data-error-message="true">{{ message }}</p>
      @if (onRetry) {
        <button type="button" data-retry-button="true" (click)="retry()">Retry</button>
      }
    </div>
  `,
})(LoadErrorBannerComponent) as Type<unknown>

beforeAll(() => setProvider(memoryProvider))
beforeEach(() => resetQueryClient())

const mounts: ComponentMount<object>[] = []
const mounted = async <M extends object>(view: Promise<ComponentMount<M>>) => {
  const result = await view
  mounts.push(result as ComponentMount<object>)
  return result
}
afterEach(async () => {
  for (const view of mounts.splice(0)) await view.destroy()
})

const flush = async (): Promise<void> => {
  for (let i = 0; i < 6; i += 1) await drain()
}

let pageCount = 0

function page(
  template: string,
  body: new () => object,
  imports: Type<unknown>[] = [],
): Type<object> {
  return Component({
    changeDetection: ChangeDetectionStrategy.Eager,
    selector: `mol-error-retry-page-${++pageCount}`,
    standalone: true,
    imports: [QueryContent, LoadErrorBanner, ...imports],
    template,
  })(body) as Type<object>
}

describe('QueryContent error and retry contract', () => {
  it('supports the portable 1-arg error callback with query.refetch through a real error-to-retry recovery', async () => {
    let attempt = 0
    const fetchItems = vi.fn(async () => {
      attempt += 1
      if (attempt === 1) throw new Error('Inventory API offline')
      return [{ id: 'item-1', label: 'Sensor A' }]
    })

    const InventoryPage = page(
      `<mol-query-content [query]="query" [pending]="pending" [error]="failed" [children]="content"></mol-query-content>
      <ng-template #pending><p role="status">Loading...</p></ng-template>
      <ng-template #failed let-err>
        <mol-test-load-error-banner [message]="err.message" [onRetry]="query.refetch"></mol-test-load-error-banner>
      </ng-template>
      <ng-template #content let-items>
        <ul data-loaded="true">
          @for (item of items; track item.id) {
            <li>{{ item.label }}</li>
          }
        </ul>
      </ng-template>`,
      class InventoryPageComponent {
        readonly query = useQuery<Array<{ id: string; label: string }>>({
          key: ['inventory', 'portable'],
          fetch: fetchItems,
        })
      },
    )

    const view = await mounted(mountComponent<object>(InventoryPage))
    await flush()
    await view.settle()

    // Error state renders LoadErrorBanner with exact error message; loaded branch stays unmounted.
    expect(view.host.querySelector('[data-loaded]')).toBeNull()
    expect(view.host.querySelector('[data-error-message]')?.textContent).toBe(
      'Inventory API offline',
    )
    expect(fetchItems).toHaveBeenCalledTimes(1)

    // Clicking retry invokes query.refetch() and transitions cleanly to loaded data.
    view.host.querySelector<HTMLButtonElement>('[data-retry-button]')!.click()
    await flush()
    await view.settle()

    expect(fetchItems).toHaveBeenCalledTimes(2)
    expect(view.host.querySelector('[data-banner="error"]')).toBeNull()
    expect(view.host.querySelector('[data-loaded] li')?.textContent).toBe('Sensor A')
  })

  it('supports the 2-arg (err, retry) callback bound to the exact query through a real error-to-retry recovery', async () => {
    let attempt = 0
    const fetchOrders = vi.fn(async () => {
      attempt += 1
      if (attempt === 1) throw new Error('Orders service timed out')
      return [{ id: 'ord-9', total: 42 }]
    })
    const fetchStats = vi.fn(async () => ({ open: 3 }))

    const OrdersDashboard = page(
      `<section>
        <mol-query-content [query]="stats" [children]="statsContent"></mol-query-content>
        <ng-template #statsContent let-s>
          <p data-stats="true">Open {{ s.open }}</p>
        </ng-template>

        <mol-query-content
          [query]="orders"
          [pending]="ordersPending"
          [error]="ordersFailed"
          [children]="ordersContent"
        ></mol-query-content>
        <ng-template #ordersPending><p role="status">Loading orders...</p></ng-template>
        <ng-template #ordersFailed let-err let-retry="retry">
          <mol-test-load-error-banner [message]="err.message" [onRetry]="retry"></mol-test-load-error-banner>
        </ng-template>
        <ng-template #ordersContent let-rows>
          <ul data-orders="true">
            @for (row of rows; track row.id) {
              <li>{{ row.id }}:{{ row.total }}</li>
            }
          </ul>
        </ng-template>
      </section>`,
      class OrdersDashboardComponent {
        readonly orders = useQuery<Array<{ id: string; total: number }>>({
          key: ['orders', 'two-arg'],
          fetch: fetchOrders,
        })
        readonly stats = useQuery<{ open: number }>({
          key: ['stats', 'two-arg'],
          fetch: fetchStats,
        })
      },
    )

    const view = await mounted(mountComponent<object>(OrdersDashboard))
    await flush()
    await view.settle()

    expect(view.host.querySelector('[data-stats]')?.textContent).toBe('Open 3')
    expect(view.host.querySelector('[data-orders]')).toBeNull()
    expect(view.host.querySelector('[data-error-message]')?.textContent).toBe(
      'Orders service timed out',
    )
    expect(fetchOrders).toHaveBeenCalledTimes(1)
    expect(fetchStats).toHaveBeenCalledTimes(1)

    view.host.querySelector<HTMLButtonElement>('[data-retry-button]')!.click()
    await flush()
    await view.settle()

    expect(fetchOrders).toHaveBeenCalledTimes(2)
    expect(fetchStats).toHaveBeenCalledTimes(1)
    expect(view.host.querySelector('[data-banner="error"]')).toBeNull()
    expect(view.host.querySelector('[data-orders] li')?.textContent).toBe('ord-9:42')
  })

  it('handles missing refetch and missing error safely on synthetic query state', async () => {
    const err = new Error('Offline without refetch')
    const oneArg = vi.fn((e: Error) => e.message)
    const FirstHost = hostOf(
      `<mol-query-content [query]="model.query" [error]="failed" [children]="content"></mol-query-content>
      <ng-template #failed let-e>
        <mol-test-load-error-banner [message]="model.oneArg(e)"></mol-test-load-error-banner>
      </ng-template>
      <ng-template #content let-value><p>{{ value }}</p></ng-template>`,
      { query: { data: undefined, status: 'error', error: err }, oneArg },
      [QueryContent, LoadErrorBanner],
    )
    const firstView = await mounted(mountComponent<object>(FirstHost))
    expect(oneArg).toHaveBeenCalledWith(err)
    expect(firstView.host.querySelector('[data-error-message]')?.textContent).toBe(
      'Offline without refetch',
    )
    expect(firstView.host.querySelector('[data-retry-button]')).toBeNull()

    const twoArg = vi.fn((e: Error, retry?: QueryContentErrorRetry) => ({ e, retry }))
    const SecondHost = hostOf(
      `<mol-query-content [query]="model.query" [error]="failed" [children]="content"></mol-query-content>
      <ng-template #failed let-e let-retry="retry">
        <div role="alert">
          <span data-msg="true">{{ model.record(e, retry) }}</span>
          <button type="button" (click)="retry?.()">Safe retry</button>
        </div>
      </ng-template>
      <ng-template #content let-value><p>{{ value }}</p></ng-template>`,
      {
        query: { data: undefined, status: 'error', error: undefined },
        record: (e: Error, retry?: QueryContentErrorRetry) => {
          twoArg(e, retry)
          return e.message
        },
      },
      [QueryContent],
    )
    const secondView = await mounted(mountComponent<object>(SecondHost))
    expect(twoArg).toHaveBeenCalled()
    const firstCall = twoArg.mock.calls[0]
    expect(firstCall).toBeDefined()
    expect(firstCall![0]).toBeInstanceOf(Error)
    expect(firstCall![1]).toBeUndefined()
    expect(() => {
      secondView.host.querySelector('button')!.click()
    }).not.toThrow()
  })

  it(
    'maintains exact declaration and runtime consistency on the built dist artifact for both 1-arg and 2-arg consumers',
    { timeout: 30_000 },
    async () => {
      const distDts = join(PKG_ROOT, 'dist', 'index.d.ts')
      const distJs = join(PKG_ROOT, 'dist', 'index.js')
      const distComponentDts = join(PKG_ROOT, 'dist', 'query-content.component.d.ts')
      const distComponentJs = join(PKG_ROOT, 'dist', 'query-content.component.js')
      expect(existsSync(distDts)).toBe(true)
      expect(existsSync(distJs)).toBe(true)
      expect(existsSync(distComponentDts)).toBe(true)
      expect(existsSync(distComponentJs)).toBe(true)

      const consumerFile = join(PKG_ROOT, '__error-retry-consumer__.ts')
      const consumerSource = `
import { Component, type TemplateRef } from '@angular/core'
import {
  QueryContent,
  type QueryContentErrorContext,
  type QueryContentErrorRetry,
  type QueryContentProps,
  useQuery,
} from './dist/index.js'

@Component({
  selector: 'mol-portable-consumer',
  standalone: true,
  imports: [QueryContent],
  template: '',
})
export class PortableConsumer {
  readonly query = useQuery<string[]>({ key: ['portable'], fetch: async () => ['ok'] })
  readonly props: QueryContentProps<string[]> = {
    query: this.query,
  }
}

export function checkErrorContext(
  ctx: QueryContentErrorContext,
  template?: TemplateRef<QueryContentErrorContext>,
): QueryContentProps<string> {
  const retry: QueryContentErrorRetry | undefined = ctx.retry ?? ctx.a1
  void retry?.()
  return {
    query: { data: undefined, status: 'error', error: new Error('Down') },
    error: template ?? null,
  }
}
`
      const options: ts.CompilerOptions = {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.NodeNext,
        moduleResolution: ts.ModuleResolutionKind.NodeNext,
        experimentalDecorators: true,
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
      const seenWithRefetch: Array<{
        err: Error
        retry: QueryContentErrorRetry | undefined
        a1: QueryContentErrorRetry | undefined
      }> = []

      const BuiltWithRefetchHost = hostOf(
        `<mol-query-content [query]="model.query" [error]="failed" [children]="content"></mol-query-content>
        <ng-template #failed let-e let-retry="retry" let-a1="a1">
          <button type="button" (click)="retry?.()">{{ model.capture(e, retry, a1) }}</button>
        </ng-template>
        <ng-template #content let-val><p>{{ val }}</p></ng-template>`,
        {
          query: { data: undefined, status: 'error', error: err, refetch },
          capture: (
            e: Error,
            retry?: QueryContentErrorRetry,
            a1?: QueryContentErrorRetry,
          ): string => {
            seenWithRefetch.push({ err: e, retry, a1 })
            return e.message
          },
        },
        [built.QueryContent],
      )
      const withRefetchView = await mounted(mountComponent<object>(BuiltWithRefetchHost))
      expect(seenWithRefetch.length).toBeGreaterThan(0)
      const withRefetchEntry = seenWithRefetch[0]
      expect(withRefetchEntry).toBeDefined()
      expect(withRefetchEntry!.err).toBe(err)
      expect(typeof withRefetchEntry!.retry).toBe('function')
      expect(withRefetchEntry!.a1).toBe(withRefetchEntry!.retry)
      withRefetchView.host.querySelector('button')!.click()
      expect(refetch).toHaveBeenCalledTimes(1)

      const seenWithoutRefetch: Array<{
        err: Error
        retry: QueryContentErrorRetry | undefined
        a1: QueryContentErrorRetry | undefined
      }> = []
      const BuiltWithoutRefetchHost = hostOf(
        `<mol-query-content [query]="model.query" [error]="failed" [children]="content"></mol-query-content>
        <ng-template #failed let-e let-retry="retry" let-a1="a1">
          <p role="alert">{{ model.capture(e, retry, a1) }}</p>
        </ng-template>
        <ng-template #content let-val><p>{{ val }}</p></ng-template>`,
        {
          query: { data: undefined, status: 'error', error: err },
          capture: (
            e: Error,
            retry?: QueryContentErrorRetry,
            a1?: QueryContentErrorRetry,
          ): string => {
            seenWithoutRefetch.push({ err: e, retry, a1 })
            return e.message
          },
        },
        [built.QueryContent],
      )
      await mounted(mountComponent<object>(BuiltWithoutRefetchHost))
      expect(seenWithoutRefetch.length).toBeGreaterThan(0)
      const withoutRefetchEntry = seenWithoutRefetch[0]
      expect(withoutRefetchEntry).toBeDefined()
      expect(withoutRefetchEntry!.err).toBe(err)
      expect(withoutRefetchEntry!.retry).toBeUndefined()
      expect(withoutRefetchEntry!.a1).toBeUndefined()
    },
  )

  it('documents the portable 1-arg pattern and optional retry argument cleanly without em-dashes', () => {
    for (const rel of ['src/index.ts', 'src/types.ts', 'src/query-content.component.ts']) {
      const content = readFileSync(join(PKG_ROOT, rel), 'utf8')
      expect(content.includes('\u2014')).toBe(false)
      expect(content).toContain('[onRetry]="query.refetch"')
      expect(content).toContain('retry')
    }
  })
})
