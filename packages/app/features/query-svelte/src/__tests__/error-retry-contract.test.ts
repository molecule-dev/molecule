// @vitest-environment jsdom
/**
 * Verifies the `QueryContent` error and retry contract across:
 * 1. Portable 1-arg `{#snippet error(err)}` with `$query.refetch` through a real error-to-retry interaction.
 * 2. 2-arg `{#snippet error(err, retry)}` bound to the exact query's `refetch`.
 * 3. Safe fallback when `query.refetch` (or `query.error`) is absent on synthetic query state.
 * 4. Clean consumer TypeScript declaration and runtime consistency against the built `dist/` artifact.
 * 5. Portable documentation in `src/index.ts`, `src/types.ts`, and `src/QueryContent.svelte` with zero em-dashes.
 *
 * @module
 */
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { type Component, createRawSnippet, flushSync, mount, type Snippet, unmount } from 'svelte'
import { svelte2tsx } from 'svelte2tsx'
import ts from 'typescript'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { resetQueryClient, setProvider } from '@molecule/app-query'
import { provider as memoryProvider } from '@molecule/app-query-memory'

import QueryContent from '../QueryContent.svelte'
import type { QueryContentErrorRetry } from '../types.js'
import ErrorRetryPortable from './helpers/ErrorRetryPortable.svelte'
import ErrorRetryTwoArg from './helpers/ErrorRetryTwoArg.svelte'
import { settle } from './helpers/harness.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const PKG_ROOT = join(HERE, '../..')
const nodeRequire = createRequire(import.meta.url)

beforeAll(() => setProvider(memoryProvider))
beforeEach(() => resetQueryClient())

const instances: (() => Promise<void>)[] = []
const containers: HTMLDivElement[] = []

afterEach(async () => {
  for (const unmounter of instances.splice(0)) await unmounter()
  for (const container of containers.splice(0)) container.remove()
})
afterAll(() => resetQueryClient())

function mountTracked<const Props extends Record<string, unknown>>(
  component: Component<Props>,
  props: Props,
): HTMLDivElement {
  const container = document.createElement('div')
  document.body.append(container)
  containers.push(container)
  const instance = mount(component, { target: container, props })
  flushSync()
  instances.push(() => unmount(instance))
  return container
}

describe('QueryContent error and retry contract', () => {
  it('supports the portable 1-arg error callback with query.refetch through a real error-to-retry recovery', async () => {
    let attempt = 0
    const fetchItems = vi.fn(async () => {
      attempt += 1
      if (attempt === 1) throw new Error('Inventory API offline')
      return [{ id: 'item-1', label: 'Sensor A' }]
    })

    const container = mountTracked(ErrorRetryPortable, { fetchItems })
    await settle()

    // Error state renders alert banner with exact error message; loaded branch stays unmounted.
    expect(container.querySelector('[data-loaded]')).toBeNull()
    expect(container.querySelector('[data-error-message]')?.textContent).toBe(
      'Inventory API offline',
    )
    expect(fetchItems).toHaveBeenCalledTimes(1)

    // Clicking retry invokes $query.refetch() and transitions cleanly to loaded data.
    container
      .querySelector<HTMLButtonElement>('[data-retry-button]')!
      .dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await settle()

    expect(fetchItems).toHaveBeenCalledTimes(2)
    expect(container.querySelector('[data-banner="error"]')).toBeNull()
    expect(container.querySelector('[data-loaded] li')?.textContent).toBe('Sensor A')
  })

  it('supports the 2-arg (err, retry) callback bound to the exact query through a real error-to-retry recovery', async () => {
    let attempt = 0
    const fetchOrders = vi.fn(async () => {
      attempt += 1
      if (attempt === 1) throw new Error('Orders service timed out')
      return [{ id: 'ord-9', total: 42 }]
    })
    const fetchStats = vi.fn(async () => ({ open: 3 }))

    const container = mountTracked(ErrorRetryTwoArg, { fetchOrders, fetchStats })
    await settle()

    expect(container.querySelector('[data-stats]')?.textContent).toBe('Open 3')
    expect(container.querySelector('[data-orders]')).toBeNull()
    expect(container.querySelector('[data-error-message]')?.textContent).toBe(
      'Orders service timed out',
    )
    expect(fetchOrders).toHaveBeenCalledTimes(1)
    expect(fetchStats).toHaveBeenCalledTimes(1)

    container
      .querySelector<HTMLButtonElement>('[data-retry-button]')!
      .dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await settle()

    expect(fetchOrders).toHaveBeenCalledTimes(2)
    expect(fetchStats).toHaveBeenCalledTimes(1)
    expect(container.querySelector('[data-banner="error"]')).toBeNull()
    expect(container.querySelector('[data-orders] li')?.textContent).toBe('ord-9:42')
  })

  it('handles missing refetch and missing error safely on synthetic query state', () => {
    const err = new Error('Offline without refetch')
    const oneArg = vi.fn((e: Error) => e.message)
    const oneArgSnippet: Snippet<[Error]> = createRawSnippet((getErr: () => Error) => {
      const message = oneArg(getErr())
      return {
        render: () =>
          `<div role="alert" data-banner="error"><p data-error-message="true">${message}</p></div>`,
      }
    })
    const children: Snippet<[unknown]> = createRawSnippet((getValue: () => unknown) => ({
      render: () => `<p>${String(getValue())}</p>`,
    }))

    const firstContainer = document.createElement('div')
    document.body.append(firstContainer)
    containers.push(firstContainer)
    const first = mount(QueryContent, {
      target: firstContainer,
      props: {
        query: { data: undefined as string | undefined, status: 'error', error: err },
        error: oneArgSnippet,
        children,
      },
    })
    flushSync()
    instances.push(() => unmount(first))

    expect(oneArg).toHaveBeenCalledExactlyOnceWith(err)
    expect(firstContainer.querySelector('[data-error-message]')?.textContent).toBe(
      'Offline without refetch',
    )
    expect(firstContainer.querySelector('[data-retry-button]')).toBeNull()

    const twoArg = vi.fn((e: Error, retry?: QueryContentErrorRetry) => ({ e, retry }))
    let capturedRetry: QueryContentErrorRetry | undefined
    const twoArgSnippet: Snippet<[Error, QueryContentErrorRetry?]> = createRawSnippet(
      (getErr: () => Error, getRetry?: () => QueryContentErrorRetry | undefined) => {
        const value = getErr()
        if (getRetry) {
          capturedRetry = getRetry()
          twoArg(value, capturedRetry)
        } else {
          capturedRetry = undefined
          twoArg(value)
        }
        return {
          render: () =>
            `<div role="alert"><span data-msg="true">${value.message}</span><button type="button">Safe retry</button></div>`,
          setup: (node) => {
            const button = node.querySelector('button')
            const handler = () => void capturedRetry?.()
            button?.addEventListener('click', handler)
            return () => button?.removeEventListener('click', handler)
          },
        }
      },
    )

    const secondContainer = document.createElement('div')
    document.body.append(secondContainer)
    containers.push(secondContainer)
    const second = mount(QueryContent, {
      target: secondContainer,
      props: {
        query: { data: undefined as string | undefined, status: 'error', error: undefined },
        error: twoArgSnippet,
        children,
      },
    })
    flushSync()
    instances.push(() => unmount(second))

    expect(twoArg).toHaveBeenCalledTimes(1)
    expect(twoArg.mock.calls[0]).toHaveLength(1)
    expect(twoArg.mock.calls[0]?.[0]).toBeInstanceOf(Error)
    expect(() => {
      secondContainer
        .querySelector('button')!
        .dispatchEvent(new MouseEvent('click', { bubbles: true }))
    }).not.toThrow()
  })

  it(
    'maintains exact declaration and runtime consistency on the built dist artifact for both 1-arg and 2-arg consumers',
    { timeout: 60_000 },
    async () => {
      const distDts = join(PKG_ROOT, 'dist', 'index.d.ts')
      const distJs = join(PKG_ROOT, 'dist', 'index.js')
      const distSvelte = join(PKG_ROOT, 'dist', 'QueryContent.svelte')
      const distSvelteDts = join(PKG_ROOT, 'dist', 'QueryContent.svelte.d.ts')
      expect(existsSync(distDts)).toBe(true)
      expect(existsSync(distJs)).toBe(true)
      expect(existsSync(distSvelte)).toBe(true)
      expect(existsSync(distSvelteDts)).toBe(true)

      const svelteConsumer = `
<script lang="ts">
  import { QueryContent, type QueryContentErrorRetry, useQuery } from './dist/index.js'

  const portableQuery = useQuery<string[]>({ key: ['portable'], fetch: async () => ['ok'] })
  const twoArgQuery = useQuery<string[]>({ key: ['two-arg'], fetch: async () => ['ok'] })
  const syntheticQuery = { data: undefined as string | undefined, status: 'error' as const, error: new Error('Down') }
  const runRetry = (retry?: QueryContentErrorRetry) => {
    void retry?.()
  }
</script>

<QueryContent query={portableQuery}>
  {#snippet error(err)}
    <div role="alert">
      <span>{err.message}</span>
      <button type="button" onclick={() => void $portableQuery.refetch()}>Retry</button>
    </div>
  {/snippet}
  {#snippet children(rows)}
    <ul>{#each rows as r (r)}<li>{r}</li>{/each}</ul>
  {/snippet}
</QueryContent>

<QueryContent query={twoArgQuery}>
  {#snippet error(err, retry)}
    <div role="alert">
      <span>{err.message}</span>
      <button type="button" onclick={() => runRetry(retry)}>Retry</button>
    </div>
  {/snippet}
  {#snippet children(rows)}
    <ul>{#each rows as r (r)}<li>{r}</li>{/each}</ul>
  {/snippet}
</QueryContent>

<QueryContent query={syntheticQuery}>
  {#snippet error(err, retry)}
    <div role="alert">
      <span>{err.message}</span>
      <button type="button" onclick={() => runRetry(retry)}>Retry</button>
    </div>
  {/snippet}
  {#snippet children(value)}
    <p>{value}</p>
  {/snippet}
</QueryContent>
`
      const emitted = svelte2tsx(svelteConsumer, {
        filename: '__error-retry-consumer__.svelte',
        isTsFile: true,
      }).code
      const consumerFile = join(PKG_ROOT, '__error-retry-consumer__.svelte.tsx')
      const options: ts.CompilerOptions = {
        strict: true,
        noEmit: true,
        skipLibCheck: true,
        types: [],
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.ESNext,
        moduleResolution: ts.ModuleResolutionKind.Bundler,
        jsx: ts.JsxEmit.ReactJSX,
      }
      const host = ts.createCompilerHost(options)
      const getSourceFile = host.getSourceFile.bind(host)
      host.getSourceFile = (path, languageVersion, onError, shouldCreateNewSourceFile) =>
        path === consumerFile
          ? ts.createSourceFile(path, emitted, languageVersion, true, ts.ScriptKind.TSX)
          : getSourceFile(path, languageVersion, onError, shouldCreateNewSourceFile)
      const diagnostics = ts.getPreEmitDiagnostics(
        ts.createProgram(
          [
            consumerFile,
            nodeRequire.resolve('svelte2tsx/svelte-shims-v4.d.ts'),
            nodeRequire.resolve('svelte2tsx/svelte-jsx-v4.d.ts'),
          ],
          options,
          host,
        ),
      )
      expect(
        diagnostics.map((d) => ({
          code: d.code,
          message: ts.flattenDiagnosticMessageText(d.messageText, '\n'),
        })),
      ).toEqual([])

      // Runtime consistency on the compiled dist/index.js + dist/QueryContent.svelte artifact.
      const built = (await import('../../dist/index.js')) as {
        QueryContent: typeof QueryContent
      }
      const refetch = vi.fn(async () => ({ data: 'recovered', status: 'success' as const }))
      const err = new Error('Built artifact check')
      const spy = vi.fn((_e: Error, _retry?: QueryContentErrorRetry) => {})
      let boundRetry: QueryContentErrorRetry | undefined

      const errorSnippet: Snippet<[Error, QueryContentErrorRetry?]> = createRawSnippet(
        (getErr: () => Error, getRetry?: () => QueryContentErrorRetry | undefined) => {
          const errorValue = getErr()
          if (getRetry) {
            boundRetry = getRetry()
            spy(errorValue, boundRetry)
          } else {
            boundRetry = undefined
            spy(errorValue)
          }
          return {
            render: () => `<button type="button">${errorValue.message}</button>`,
            setup: (node) => {
              const handler = () => void boundRetry?.()
              node.addEventListener('click', handler)
              return () => node.removeEventListener('click', handler)
            },
          }
        },
      )
      const childrenSnippet: Snippet<[unknown]> = createRawSnippet((getVal: () => unknown) => ({
        render: () => `<p>${String(getVal())}</p>`,
      }))

      const withRefetchHost = document.createElement('div')
      document.body.append(withRefetchHost)
      containers.push(withRefetchHost)
      const withRefetch = mount(built.QueryContent, {
        target: withRefetchHost,
        props: {
          query: { data: undefined as string | undefined, status: 'error', error: err, refetch },
          error: errorSnippet,
          children: childrenSnippet,
        },
      })
      flushSync()
      instances.push(() => unmount(withRefetch))

      expect(spy).toHaveBeenCalledTimes(1)
      expect(spy.mock.calls[0]?.[0]).toBe(err)
      expect(typeof spy.mock.calls[0]?.[1]).toBe('function')
      withRefetchHost
        .querySelector('button')!
        .dispatchEvent(new MouseEvent('click', { bubbles: true }))
      expect(refetch).toHaveBeenCalledTimes(1)

      const withoutRefetchSpy = vi.fn((_e: Error, _retry?: QueryContentErrorRetry) => {})
      const withoutRefetchSnippet: Snippet<[Error, QueryContentErrorRetry?]> = createRawSnippet(
        (getErr: () => Error, getRetry?: () => QueryContentErrorRetry | undefined) => {
          const errorValue = getErr()
          if (getRetry) withoutRefetchSpy(errorValue, getRetry())
          else withoutRefetchSpy(errorValue)
          return { render: () => `<p role="alert">${errorValue.message}</p>` }
        },
      )
      const withoutRefetchHost = document.createElement('div')
      document.body.append(withoutRefetchHost)
      containers.push(withoutRefetchHost)
      const withoutRefetch = mount(built.QueryContent, {
        target: withoutRefetchHost,
        props: {
          query: { data: undefined as string | undefined, status: 'error', error: err },
          error: withoutRefetchSnippet,
          children: childrenSnippet,
        },
      })
      flushSync()
      instances.push(() => unmount(withoutRefetch))
      expect(withoutRefetchSpy).toHaveBeenCalledExactlyOnceWith(err)
    },
  )

  it('documents the portable 1-arg pattern and optional retry argument cleanly without em-dashes', () => {
    for (const rel of ['src/index.ts', 'src/types.ts', 'src/QueryContent.svelte']) {
      const content = readFileSync(join(PKG_ROOT, rel), 'utf8')
      expect(content.includes('\u2014')).toBe(false)
      expect(content).toContain('onRetry={$query.refetch}')
      expect(content).toContain('retry')
    }
  })
})
