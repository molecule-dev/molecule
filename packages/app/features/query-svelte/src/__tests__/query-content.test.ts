// @vitest-environment jsdom
/**
 * `QueryContent` behavioral tests, ported from `@molecule/app-query-react`'s
 * own suite: the loaded branch mounts only with a real document, status never
 * mounts item actions, cached data stays actionable through a failed refresh,
 * and false, zero, an empty list and null are documents of their own kinds.
 */
import { type Component, createRawSnippet, flushSync, mount, type Snippet, unmount } from 'svelte'
import { type Readable, type Writable, writable } from 'svelte/store'
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'

import type { QueryOptions } from '@molecule/app-query'
import { getQueryClient, resetQueryClient, setProvider } from '@molecule/app-query'
import { provider } from '@molecule/app-query-memory'

import QueryContent from '../QueryContent.svelte'
import type { QueryContentErrorRetry, UseQueryResult } from '../types.js'
import ErrorRetryWarehouse from './helpers/ErrorRetryWarehouse.svelte'
import { deferred, settle } from './helpers/harness.js'
import Items from './helpers/Items.svelte'
import RecordRegion from './helpers/Record.svelte'
import ScheduleRecord from './helpers/ScheduleRecord.svelte'
import StaticForm from './helpers/StaticForm.svelte'

beforeAll(() => setProvider(provider))
beforeEach(() => resetQueryClient())

/** The mounted instances, unmounted after every test. */
const instances: (() => Promise<void>)[] = []
/** The containers, removed after every test. */
const containers: HTMLDivElement[] = []
afterEach(async () => {
  for (const unmounter of instances.splice(0)) await unmounter()
  for (const container of containers.splice(0)) container.remove()
})
afterAll(() => resetQueryClient())

/** The props the record-region helper takes at one document type. */
type RecordRegionProps<T> = {
  /** The options store the helper's query observes. */
  options: Readable<QueryOptions<T> | null>
  /** Receives every query result. */
  capture?: (result: UseQueryResult<T>) => void
  /** Receives every committed record. */
  onCommit?: (record: T) => void
  /** Counts error-branch renders. */
  onError?: () => void
  /** The action button's label for a record. */
  label?: (record: T) => string
}

/** The props the list helper takes at one item type. */
type ItemsProps<T> = {
  /** The options store the helper's query observes. */
  options: Readable<QueryOptions<T[]> | null>
  /** Receives the clicked item. */
  onPick: (item: T) => void
}

/**
 * Mounts a helper component, checked against that component's own props.
 *
 * @param component - The helper component to mount.
 * @param props - The props to pass it.
 * @returns The container the helper rendered into.
 */
function track<const Props extends Record<string, unknown>>(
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

/** A writable options store the test can change on the same mount. */
const optionsOf = <T>(initial: QueryOptions<T> | null): Writable<QueryOptions<T> | null> =>
  writable<QueryOptions<T> | null>(initial)

interface RecordHandle<T> {
  container: HTMLDivElement
  latest: () => UseQueryResult<T> | undefined
  committed: T[]
  errorRenders: number
  setOptions: (next: QueryOptions<T> | null) => void
}

/** Mounts the record region with a result capture and commit/error recorders. */
function mountRecord<T>(
  initial: QueryOptions<T> | null,
  label?: (record: T) => string,
): RecordHandle<T> {
  const options = optionsOf(initial)
  let latest: UseQueryResult<T> | undefined
  const committed: T[] = []
  const counters = { errors: 0 }
  const container = track<RecordRegionProps<T>>(RecordRegion, {
    options,
    capture: (result: UseQueryResult<T>) => {
      latest = result
    },
    onCommit: (record: T) => committed.push(record),
    onError: () => {
      counters.errors += 1
    },
    label,
  })
  return {
    container,
    latest: () => latest,
    committed,
    get errorRenders(): number {
      return counters.errors
    },
    setOptions: (next) => {
      options.set(next)
      flushSync()
    },
  }
}

it('keeps loading status outside a list: the first item is always real data', async () => {
  const gate = deferred<string[]>()
  const picked: unknown[] = []
  const container = track<ItemsProps<string>>(Items, {
    options: optionsOf({ key: ['categories'], fetch: async () => gate.promise }),
    onPick: (item: unknown) => picked.push(item),
  })
  expect(container.querySelector('ul, button')).toBeNull()
  expect(container.querySelector('[role="status"]')?.textContent).toBe('Loading…')
  gate.resolve(['Books'])
  await settle()
  const firstButton = container.querySelector('ul > li:first-child button')
  expect(firstButton?.textContent).toBe('Books')
  firstButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
  await settle(1)
  expect(picked).toEqual(['Books'])
})

it('does not expose a follow-like toggle before its target exists; the first click saves once', async () => {
  interface Repository {
    id: string
    watched: boolean
  }
  const gate = deferred<Repository>()
  const committed: string[] = []
  const container = track<RecordRegionProps<Repository>>(RecordRegion, {
    options: optionsOf<Repository>({
      key: ['repository', 'a'],
      fetch: async () => gate.promise,
    }),
    onCommit: (repository: Repository) => committed.push(repository.id),
    label: (repository: Repository) => (repository.watched ? 'Unwatch' : 'Watch'),
  })
  expect(container.querySelector('button')).toBeNull()
  gate.resolve({ id: 'a', watched: false })
  await settle()
  const button = container.querySelector('button')
  expect(button?.textContent).toBe('Watch')
  button?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
  await settle(1)
  expect(committed).toEqual(['a'])
})

it('drops old record actions immediately when a new key has no data', async () => {
  getQueryClient().set(['repository', 'a'], { id: 'a' })
  const options = optionsOf<{ id: string }>({
    key: ['repository', 'a'],
    fetch: async () => new Promise<{ id: string }>(() => {}),
  })
  const container = track<RecordRegionProps<{ id: string }>>(RecordRegion, {
    options,
    label: (record: { id: string }) => record.id,
  })
  expect(container.textContent).toBe('a')
  options.set({
    key: ['repository', 'b'],
    fetch: async () => new Promise<{ id: string }>(() => {}),
  })
  flushSync()
  expect(container.querySelector('button')).toBeNull()
  await settle()
})

it('counterexample: cached data stays actionable through a pending and failed refresh', async () => {
  const client = getQueryClient()
  client.set(['book'], { id: 'one' })
  client.invalidate(['book'])
  const gate = deferred<{ id: string }>()
  const handle = mountRecord<{ id: string }>(
    { key: ['book'], fetch: async () => gate.promise },
    (book) => book.id,
  )
  expect(handle.container.querySelector('button')?.textContent).toBe('one')
  gate.reject(new Error('Offline'))
  await settle()
  expect(handle.container.querySelector('button')?.textContent).toBe('one')
  expect(handle.errorRenders).toBe(0)
})

it('an initial failure never mounts its resource actions and can recover on retry', async () => {
  let fail = true
  const fetch = vi.fn(async (): Promise<{ id: string }> => {
    if (fail) throw Error('Offline')
    return { id: 'one' }
  })
  const handle = mountRecord<{ id: string }>({ key: ['book'], fetch }, (book) => book.id)
  await settle()
  expect(handle.container.querySelector('button')).toBeNull()
  expect(handle.container.querySelector('[role="alert"]')?.textContent).toBe(
    'Failed (Error: Offline)',
  )
  fail = false
  await handle.latest()?.refetch()
  await settle()
  expect(handle.container.querySelector('button')?.textContent).toBe('one')
})

const falsyData: unknown[][] = [[false], [0], [''], [[]]]
it.each(falsyData)(
  'counterexample: valid empty or false data reaches the loaded branch (%j)',
  (data) => {
    const seen: unknown[] = []
    // A snippet's arguments arrive as getters (Svelte's calling convention).
    const children: Snippet<[unknown]> = createRawSnippet((getData: () => unknown) => {
      seen.push(getData())
      return { render: () => '<p>Ready</p>' }
    })
    const container = document.createElement('div')
    document.body.append(container)
    containers.push(container)
    const instance = mount(QueryContent, {
      target: container,
      props: { query: { data, status: 'success', error: undefined }, children },
    })
    flushSync()
    instances.push(() => unmount(instance))
    expect(seen).toEqual([data])
    expect(container.textContent).toBe('Ready')
  },
)

it('a loaded null is missing rather than pending or actionable', () => {
  const seen: unknown[] = []
  const children: Snippet<[unknown]> = createRawSnippet((getData: () => unknown) => {
    seen.push(getData())
    return { render: () => '<button type="button">Act</button>' }
  })
  const missing: Snippet = createRawSnippet(() => ({ render: () => '<p>Not found</p>' }))
  const container = document.createElement('div')
  document.body.append(container)
  containers.push(container)
  const instance = mount(QueryContent, {
    target: container,
    props: { query: { data: null, status: 'success', error: undefined }, missing, children },
  })
  flushSync()
  instances.push(() => unmount(instance))
  expect(seen).toEqual([])
  expect(container.textContent).toBe('Not found')
})

it('routes HTTP 404 query errors to missing when provided, while keeping 500s on error', () => {
  const notFound = Object.assign(new Error('Not found'), { status: 404 })
  const nestedNotFound = Object.assign(new Error('Missing'), { response: { status: 404 } })
  const serverErr = Object.assign(new Error('Server error'), { status: 500 })
  const errorRender = vi.fn((err: Error) => err.message)
  const seenChildren: unknown[] = []
  const error: Snippet<[Error]> = createRawSnippet((getErr: () => Error) => {
    const err = getErr()
    const message = errorRender(err)
    return { render: () => `<p role="alert">${message}</p>` }
  })
  const children: Snippet<[unknown]> = createRawSnippet((getData: () => unknown) => {
    seenChildren.push(getData())
    return { render: () => '<button type="button">Act</button>' }
  })
  const missing: Snippet = createRawSnippet(() => ({ render: () => '<p>Record missing</p>' }))

  const query = writable<{
    data: unknown
    status: 'idle' | 'loading' | 'success' | 'error'
    error: Error | undefined
  }>({
    data: undefined,
    status: 'error',
    error: notFound,
  })
  const container = document.createElement('div')
  document.body.append(container)
  containers.push(container)
  const instance = mount(QueryContent, {
    target: container,
    props: { query, missing, error, children },
  })
  flushSync()
  instances.push(() => unmount(instance))
  expect(container.textContent).toBe('Record missing')
  expect(errorRender).not.toHaveBeenCalled()
  expect(seenChildren).toEqual([])

  query.set({ data: undefined, status: 'error', error: nestedNotFound })
  flushSync()
  expect(container.textContent).toBe('Record missing')
  expect(errorRender).not.toHaveBeenCalled()

  query.set({ data: undefined, status: 'error', error: serverErr })
  flushSync()
  expect(container.querySelector('[role="alert"]')?.textContent).toBe('Server error')
  expect(errorRender).toHaveBeenCalledTimes(1)

  // Without `missing`, a 404 still falls through to `error`.
  const fallbackContainer = document.createElement('div')
  document.body.append(fallbackContainer)
  containers.push(fallbackContainer)
  const fallbackInstance = mount(QueryContent, {
    target: fallbackContainer,
    props: {
      query: { data: undefined, status: 'error', error: notFound },
      error,
      children,
    },
  })
  flushSync()
  instances.push(() => unmount(fallbackInstance))
  expect(fallbackContainer.querySelector('[role="alert"]')?.textContent).toBe('Not found')
})

it('mounts the form with loaded values and resets it when an already cached record opens', async () => {
  const client = getQueryClient()
  client.set(['schedule', 'b'], { title: 'Thursday' })
  const gate = deferred<{ title: string }>()
  const id = writable<PropertyKey>('a')
  const options = optionsOf<{ title: string }>({
    key: ['schedule', 'a'],
    fetch: async () => gate.promise,
  })
  const container = track(ScheduleRecord, { options, id })
  expect(container.querySelector('form')).toBeNull()
  gate.resolve({ title: 'Tuesday' })
  await settle()
  expect(container.querySelector<HTMLInputElement>('input')?.value).toBe('Tuesday')
  container.querySelector('button')!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
  await settle(1)
  client.set(['schedule', 'a'], { title: 'Tuesday, revised' })
  await settle()
  expect(container.querySelector<HTMLInputElement>('input')?.value).toBe('Unsaved')
  options.set({ key: ['schedule', 'b'], fetch: async () => gate.promise })
  id.set('b')
  flushSync()
  expect(container.querySelector<HTMLInputElement>('input')?.value).toBe('Thursday')
})

it('keeps a previous query key out of the form until the new record arrives', async () => {
  const client = getQueryClient()
  client.set(['schedule', 'a'], { title: 'Tuesday' })
  const gate = deferred<{ title: string }>()
  const id = writable<PropertyKey>('a')
  const options = optionsOf<{ title: string }>({
    key: ['schedule', 'a'],
    fetch: async () => gate.promise,
    keepPreviousData: true,
    principal: 'public',
  })
  const container = track(ScheduleRecord, { options, id })
  await settle()
  expect(container.querySelector<HTMLInputElement>('input')?.value).toBe('Tuesday')
  options.set({
    key: ['schedule', 'b'],
    fetch: async () => gate.promise,
    keepPreviousData: true,
    principal: 'public',
  })
  id.set('b')
  flushSync()
  expect(container.querySelector('form')).toBeNull()
  expect(container.querySelector('[role="status"]')?.textContent).toBe('Loading schedule')
  gate.resolve({ title: 'Thursday' })
  await settle()
  expect(container.querySelector<HTMLInputElement>('input')?.value).toBe('Thursday')
})

it('counterexample: a form with static initial values retains its draft on rerender', async () => {
  const container = track(StaticForm, {})
  expect(container.querySelector<HTMLInputElement>('input')?.value).toBe('New schedule')
  container.querySelector('form button')?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
  await settle(1)
  expect(container.querySelector<HTMLInputElement>('input')?.value).toBe('Unsaved')
  container
    .querySelector('button[data-rerender]')
    ?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
  flushSync()
  expect(container.querySelector('[data-count]')?.textContent).toBe('1')
  expect(container.querySelector<HTMLInputElement>('input')?.value).toBe('Unsaved')
})

it('wraps rendered content when className is provided', () => {
  const container = track(QueryContent as never, {
    query: { data: { name: 'Alpha' }, status: 'success', error: undefined },
    className: 'qc-wrap',
    children: createRawSnippet<[() => { name: string }]>((doc) => ({
      render: () => `<p>${doc().name}</p>`,
    })) as Snippet<[{ name: string }]>,
  })
  const wrapper = container.firstElementChild as HTMLElement | null
  expect(wrapper?.tagName).toBe('DIV')
  expect(wrapper?.className).toBe('qc-wrap')
  expect(wrapper?.textContent).toBe('Alpha')
})

it('renders static children when the document loads', () => {
  const container = track(QueryContent as never, {
    query: { data: { name: 'Alpha' }, status: 'success', error: undefined },
    children: createRawSnippet(() => ({ render: () => '<p>Loaded static content</p>' })),
  })
  expect(container.textContent).toBe('Loaded static content')
})

it('passes a retry callback bound to the exact query refetch and isolates pending, error, empty, and loaded states outside item selectors', async () => {
  let attempt = 0
  const second = deferred<Array<{ id: string; sku: string }>>()
  const fetchShipments = vi.fn(async () => {
    attempt += 1
    if (attempt === 1) throw new Error('Warehouse API offline')
    if (attempt === 2) return second.promise
    return [{ id: 's-1', sku: 'BOLT-10' }]
  })
  const fetchSummary = vi.fn(async () => ({ openCount: 4 }))

  let refetchShipments!: () => Promise<unknown>
  const container = track(ErrorRetryWarehouse, {
    fetchShipments,
    fetchSummary,
    captureRefetch: (fn: () => Promise<unknown>) => {
      refetchShipments = fn
    },
  })
  await settle()

  // Error branch renders outside item selectors; summary loaded independently.
  expect(container.querySelector('[data-summary]')?.textContent).toBe('Open: 4')
  expect(container.querySelector('[data-list="shipments"]')).toBeNull()
  expect(container.querySelector('.shipment-row')).toBeNull()
  expect(container.querySelector('[data-section="shipments"]')?.textContent).toContain(
    'Warehouse API offline',
  )
  expect(fetchShipments).toHaveBeenCalledTimes(1)
  expect(fetchSummary).toHaveBeenCalledTimes(1)

  // Clicking the QueryContent-supplied retry refetches ONLY shipmentsQuery, never summaryQuery.
  container
    .querySelector<HTMLButtonElement>('[data-retry="shipments"]')!
    .dispatchEvent(new MouseEvent('click', { bubbles: true }))
  await settle(1)
  expect(fetchShipments).toHaveBeenCalledTimes(2)
  expect(fetchSummary).toHaveBeenCalledTimes(1)

  // Empty array renders the exclusive empty branch outside item selectors.
  second.resolve([])
  await settle()
  expect(container.querySelector('[data-empty="shipments"]')?.textContent).toBe(
    'No shipments scheduled.',
  )
  expect(container.querySelector('[data-list="shipments"]')).toBeNull()
  expect(container.querySelector('.shipment-row')).toBeNull()

  // Subsequent populated refetch renders only real items.
  await refetchShipments()
  await settle()
  expect(container.querySelector('[data-empty="shipments"]')).toBeNull()
  expect(container.querySelectorAll('.shipment-row')).toHaveLength(1)
  expect(container.querySelector('.shipment-row')?.textContent).toBe('BOLT-10')
})

it('omits the retry argument when a synthetic query state does not provide refetch', () => {
  const err = new Error('Offline')
  const errorRender = vi.fn(
    (e: Error, retry?: QueryContentErrorRetry) => `${e.message}:${String(retry)}`,
  )
  const error: Snippet<[Error, QueryContentErrorRetry?]> = createRawSnippet(
    (getErr: () => Error, getRetry?: () => QueryContentErrorRetry | undefined) => {
      const value = getErr()
      const text = getRetry ? errorRender(value, getRetry()) : errorRender(value)
      return { render: () => `<p role="alert">${text}</p>` }
    },
  )
  const children: Snippet<[unknown]> = createRawSnippet((getValue: () => unknown) => ({
    render: () => `<p>${String(getValue())}</p>`,
  }))
  const container = document.createElement('div')
  document.body.append(container)
  containers.push(container)
  const instance = mount(QueryContent, {
    target: container,
    props: {
      query: { data: undefined as string | undefined, status: 'error', error: err },
      error,
      children,
    },
  })
  flushSync()
  instances.push(() => unmount(instance))
  expect(errorRender).toHaveBeenCalledExactlyOnceWith(err)
  expect(container.querySelector('[role="alert"]')?.textContent).toBe('Offline:undefined')
})
