import { act, createElement as h, useEffect, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'

import { getQueryClient, resetQueryClient, setProvider } from '@molecule/app-query'
import { provider } from '@molecule/app-query-memory'

import { QueryContent } from '../query-content.js'
import { useQuery } from '../useQuery.js'

beforeAll(() => setProvider(provider))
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
const flush = () => act(async () => {})

it('keeps loading status outside a list: the first item is always real data', async () => {
  let resolve!: (value: string[]) => void
  const request = new Promise<string[]>((r) => {
    resolve = r
  })
  const selected = vi.fn()
  function Sidebar() {
    const query = useQuery({ key: ['categories'], fetch: async () => request })
    return h(QueryContent<string[]>, {
      query,
      pending: h('p', { role: 'status' }, 'Loading…'),
      children: (items) =>
        h(
          'ul',
          {},
          items.map((item) =>
            h(
              'li',
              { key: item },
              h('button', { className: 'category-pill', onClick: () => selected(item) }, item),
            ),
          ),
        ),
    })
  }
  mount(Sidebar)
  expect(host.querySelector('ul, .category-pill')).toBeNull()
  expect(host.querySelector('[role="status"]')?.textContent).toBe('Loading…')
  await act(async () => resolve(['Books']))
  act(() => host.querySelector<HTMLButtonElement>('ul > li:first-child button')!.click())
  expect(selected).toHaveBeenCalledExactlyOnceWith('Books')
})

it('does not expose a follow-like toggle before its target exists; the first click saves once', async () => {
  type Repository = { id: string; watched: boolean }
  let resolve!: (value: Repository) => void
  const request = new Promise<Repository>((r) => {
    resolve = r
  })
  const commit = vi.fn()
  function RepositoryPage() {
    const query = useQuery({ key: ['repository', 'a'], fetch: async () => request })
    return h(QueryContent<Repository>, {
      query,
      children: (repository) =>
        h(
          'button',
          { onClick: () => commit(repository.id, !repository.watched) },
          repository.watched ? 'Unwatch' : 'Watch',
        ),
    })
  }
  mount(RepositoryPage)
  expect(host.querySelector('button')).toBeNull()
  await act(async () => resolve({ id: 'a', watched: false }))
  act(() => host.querySelector('button')!.click())
  expect(commit).toHaveBeenCalledExactlyOnceWith('a', true)
})

it('drops old record actions immediately when a new key has no data', async () => {
  getQueryClient().set(['repository', 'a'], { id: 'a' })
  let id = 'a'
  function Page() {
    const query = useQuery({
      key: ['repository', id],
      fetch: async () => new Promise<{ id: string }>(() => {}),
    })
    return h(QueryContent<{ id: string }>, {
      query,
      children: (record) => h('button', {}, record.id),
    })
  }
  mount(Page)
  expect(host.textContent).toBe('a')
  id = 'b'
  act(() => root!.render(h(Page)))
  expect(host.querySelector('button')).toBeNull()
  await flush()
})

it('counterexample: cached data stays actionable through a pending and failed refresh', async () => {
  const client = getQueryClient()
  client.set(['book'], { id: 'one' })
  client.invalidate(['book'])
  let reject!: (error: Error) => void
  const request = new Promise<{ id: string }>((_, r) => {
    reject = r
  })
  const error = vi.fn(() => h('p', { role: 'alert' }, 'Failed'))
  function Page() {
    const query = useQuery({ key: ['book'], fetch: async () => request })
    return h(QueryContent<{ id: string }>, {
      query,
      error,
      children: (book) => h('button', {}, book.id),
    })
  }
  mount(Page)
  expect(host.querySelector('button')?.textContent).toBe('one')
  await act(async () => reject(new Error('Offline')))
  expect(host.querySelector('button')?.textContent).toBe('one')
  expect(error).not.toHaveBeenCalled()
})

it('an initial failure never mounts its resource actions and can recover on retry', async () => {
  let fail = true
  let retry: () => Promise<unknown> = async () => {}
  function Page() {
    const query = useQuery({
      key: ['book'],
      fetch: async () => {
        if (fail) throw Error('Offline')
        return { id: 'one' }
      },
    })
    const { refetch } = query
    useEffect(() => {
      retry = refetch
    })
    return h(QueryContent<{ id: string }>, {
      query,
      error: () => h('p', { role: 'alert' }, 'Failed'),
      children: (book) => h('button', {}, book.id),
    })
  }
  mount(Page)
  await flush()
  expect(host.querySelector('button')).toBeNull()
  expect(host.querySelector('[role="alert"]')?.textContent).toBe('Failed')
  fail = false
  await act(async () => {
    await retry()
  })
  expect(host.querySelector('button')?.textContent).toBe('one')
})

// Each case is wrapped: it.each spreads an array case into arguments, so a bare
// `[]` would pass no argument and test `undefined` instead of an empty array.
it.each([[false], [0], [''], [[]]])(
  'counterexample: valid empty or false data reaches the loaded branch (%j)',
  (data) => {
    const render = vi.fn(() => h('p', {}, 'Ready'))
    mount(() =>
      h(QueryContent, { query: { data, status: 'success', error: undefined }, children: render }),
    )
    expect(render).toHaveBeenCalledWith(data)
    expect(host.textContent).toBe('Ready')
  },
)

it('a loaded null is missing rather than pending or actionable', () => {
  const children = vi.fn(() => h('button', {}, 'Act'))
  mount(() =>
    h(QueryContent, {
      query: { data: null, status: 'success', error: undefined },
      missing: h('p', {}, 'Not found'),
      children,
    }),
  )
  expect(children).not.toHaveBeenCalled()
  expect(host.textContent).toBe('Not found')
})

it('routes HTTP 404 query errors to missing when provided, while keeping 500s on error', () => {
  const notFound = Object.assign(new Error('Not found'), { status: 404 })
  const nestedNotFound = Object.assign(new Error('Missing'), { response: { status: 404 } })
  const serverErr = Object.assign(new Error('Server error'), { status: 500 })
  const errorRender = vi.fn((err: Error) => h('p', { role: 'alert' }, err.message))
  const children = vi.fn(() => h('button', {}, 'Act'))

  mount(() =>
    h(QueryContent, {
      query: { data: undefined, status: 'error', error: notFound },
      missing: h('p', {}, 'Record missing'),
      error: errorRender,
      children,
    }),
  )
  expect(host.textContent).toBe('Record missing')
  expect(errorRender).not.toHaveBeenCalled()
  expect(children).not.toHaveBeenCalled()

  act(() =>
    root!.render(
      h(QueryContent, {
        query: { data: undefined, status: 'error', error: nestedNotFound },
        missing: h('p', {}, 'Record missing'),
        error: errorRender,
        children,
      }),
    ),
  )
  expect(host.textContent).toBe('Record missing')
  expect(errorRender).not.toHaveBeenCalled()

  act(() =>
    root!.render(
      h(QueryContent, {
        query: { data: undefined, status: 'error', error: serverErr },
        missing: h('p', {}, 'Record missing'),
        error: errorRender,
        children,
      }),
    ),
  )
  expect(host.querySelector('[role="alert"]')?.textContent).toBe('Server error')
  expect(errorRender).toHaveBeenCalledTimes(1)

  // Without `missing`, a 404 still falls through to `error`.
  act(() =>
    root!.render(
      h(QueryContent, {
        query: { data: undefined, status: 'error', error: notFound },
        error: errorRender,
        children,
      }),
    ),
  )
  expect(host.querySelector('[role="alert"]')?.textContent).toBe('Not found')
})

function ScheduleForm({ title }: { title: string }) {
  const [draft, setDraft] = useState(title)
  return h(
    'form',
    {},
    h('input', { value: draft, readOnly: true }),
    h('button', { type: 'button', onClick: () => setDraft('Unsaved') }, 'Edit'),
  )
}

it('mounts the form with loaded values and resets it when an already cached record opens', async () => {
  const client = getQueryClient()
  client.set(['schedule', 'b'], { title: 'Thursday' })
  let id = 'a'
  let resolve!: (data: { title: string }) => void
  const first = new Promise<{ title: string }>((done) => {
    resolve = done
  })
  function Page() {
    const query = useQuery({ key: ['schedule', id], fetch: async () => first })
    return h(QueryContent<{ title: string }>, {
      query,
      recordKey: id,
      pending: h('p', { role: 'status' }, 'Loading schedule'),
      children: (record) => h(ScheduleForm, record),
    })
  }
  mount(Page)
  expect(host.querySelector('form')).toBeNull()
  await act(async () => resolve({ title: 'Tuesday' }))
  expect(host.querySelector('input')?.value).toBe('Tuesday')
  act(() => host.querySelector('button')!.click())
  act(() => client.set(['schedule', 'a'], { title: 'Tuesday, revised' }))
  expect(host.querySelector('input')?.value).toBe('Unsaved')
  id = 'b'
  act(() => root!.render(h(Page)))
  expect(host.querySelector('input')?.value).toBe('Thursday')
})

it('keeps a previous query key out of the form until the new record arrives', async () => {
  const client = getQueryClient()
  client.set(['schedule', 'a'], { title: 'Tuesday' })
  let id = 'a'
  let resolve!: (data: { title: string }) => void
  const second = new Promise<{ title: string }>((done) => {
    resolve = done
  })
  function Page() {
    const query = useQuery({
      key: ['schedule', id],
      fetch: async () => second,
      keepPreviousData: true,
      principal: 'public',
    })
    return h(QueryContent<{ title: string }>, {
      query,
      recordKey: id,
      pending: h('p', { role: 'status' }, 'Loading schedule'),
      children: (record) => h(ScheduleForm, record),
    })
  }
  mount(Page)
  expect(host.querySelector('input')?.value).toBe('Tuesday')
  id = 'b'
  act(() => root!.render(h(Page)))
  expect(host.querySelector('form')).toBeNull()
  expect(host.querySelector('[role="status"]')?.textContent).toBe('Loading schedule')
  await act(async () => resolve({ title: 'Thursday' }))
  expect(host.querySelector('input')?.value).toBe('Thursday')
})

it('counterexample: a form with static initial values retains its draft on rerender', () => {
  function Page() {
    return h(ScheduleForm, { title: 'New schedule' })
  }
  mount(Page)
  expect(host.querySelector('input')?.value).toBe('New schedule')
  act(() => host.querySelector('button')!.click())
  act(() => root!.render(h(Page)))
  expect(host.querySelector('input')?.value).toBe('Unsaved')
})

it('wraps rendered content when className is provided', () => {
  mount(() =>
    h(QueryContent<{ name: string }>, {
      query: { data: { name: 'Alpha' }, status: 'success', error: undefined },
      className: 'qc-wrap',
      children: (doc) => h('p', {}, doc.name),
    }),
  )
  const wrapper = host.firstElementChild as HTMLElement | null
  expect(wrapper?.tagName).toBe('DIV')
  expect(wrapper?.className).toBe('qc-wrap')
  expect(wrapper?.textContent).toBe('Alpha')
})

it('renders static children when the document loads', () => {
  mount(() =>
    h(QueryContent<{ name: string }>, {
      query: { data: { name: 'Alpha' }, status: 'success', error: undefined },
      children: h('p', {}, 'Loaded static content'),
    }),
  )
  expect(host.textContent).toBe('Loaded static content')
})

it('passes a retry callback bound to the exact query refetch and isolates pending, error, empty, and loaded states outside item selectors', async () => {
  let attempt = 0
  let resolveSecond!: (value: Array<{ id: string; sku: string }>) => void
  const fetchShipments = vi.fn(async () => {
    attempt += 1
    if (attempt === 1) throw new Error('Warehouse API offline')
    if (attempt === 2) {
      return new Promise<Array<{ id: string; sku: string }>>((resolve) => {
        resolveSecond = resolve
      })
    }
    return [{ id: 's-1', sku: 'BOLT-10' }]
  })
  const fetchSummary = vi.fn(async () => ({ openCount: 4 }))

  let refetchShipments!: () => Promise<unknown>
  function WarehouseDashboard() {
    const shipmentsQuery = useQuery({ key: ['shipments'], fetch: fetchShipments })
    const summaryQuery = useQuery({ key: ['warehouse-summary'], fetch: fetchSummary })
    refetchShipments = shipmentsQuery.refetch
    return h(
      'main',
      {},
      h(QueryContent<{ openCount: number }>, {
        query: summaryQuery,
        pending: h('p', { role: 'status' }, 'Loading summary...'),
        error: (err, retry) =>
          h(
            'div',
            { role: 'alert', 'data-section': 'summary' },
            err.message,
            h('button', { type: 'button', onClick: () => void retry?.() }, 'Retry summary'),
          ),
        children: (summary) => h('p', { 'data-summary': 'true' }, `Open: ${summary.openCount}`),
      }),
      h(QueryContent<Array<{ id: string; sku: string }>>, {
        query: shipmentsQuery,
        pending: h('p', { role: 'status', 'data-pending': 'shipments' }, 'Loading shipments...'),
        error: (err, retry) =>
          h(
            'div',
            { role: 'alert', 'data-section': 'shipments' },
            h('span', {}, err.message),
            h(
              'button',
              { type: 'button', 'data-retry': 'shipments', onClick: () => void retry?.() },
              'Retry shipments',
            ),
          ),
        empty: {
          when: (rows) => rows.length === 0,
          render: () => h('p', { 'data-empty': 'shipments' }, 'No shipments scheduled.'),
        },
        children: (rows) =>
          h(
            'ul',
            { 'data-list': 'shipments' },
            rows.map((row) => h('li', { key: row.id, className: 'shipment-row' }, row.sku)),
          ),
      }),
    )
  }

  mount(WarehouseDashboard)
  await flush()

  // Error branch renders outside item selectors; summary loaded independently.
  expect(host.querySelector('[data-summary]')?.textContent).toBe('Open: 4')
  expect(host.querySelector('[data-list="shipments"]')).toBeNull()
  expect(host.querySelector('.shipment-row')).toBeNull()
  expect(host.querySelector('[data-section="shipments"]')?.textContent).toContain(
    'Warehouse API offline',
  )
  expect(fetchShipments).toHaveBeenCalledTimes(1)
  expect(fetchSummary).toHaveBeenCalledTimes(1)

  // Clicking the QueryContent-supplied retry refetches ONLY shipmentsQuery, never summaryQuery.
  act(() => host.querySelector<HTMLButtonElement>('[data-retry="shipments"]')!.click())
  expect(fetchShipments).toHaveBeenCalledTimes(2)
  expect(fetchSummary).toHaveBeenCalledTimes(1)

  // Empty array renders the exclusive empty branch outside item selectors.
  await act(async () => resolveSecond([]))
  expect(host.querySelector('[data-empty="shipments"]')?.textContent).toBe(
    'No shipments scheduled.',
  )
  expect(host.querySelector('[data-list="shipments"]')).toBeNull()
  expect(host.querySelector('.shipment-row')).toBeNull()

  // Subsequent populated refetch renders only real items.
  await act(async () => {
    await refetchShipments()
  })
  expect(host.querySelector('[data-empty="shipments"]')).toBeNull()
  expect(host.querySelectorAll('.shipment-row')).toHaveLength(1)
  expect(host.querySelector('.shipment-row')?.textContent).toBe('BOLT-10')
})

it('omits the retry argument when a synthetic query state does not provide refetch', () => {
  const err = new Error('Offline')
  const errorRender = vi.fn((e: Error, retry?: () => Promise<unknown>) =>
    h('p', { role: 'alert' }, `${e.message}:${String(retry)}`),
  )
  mount(() =>
    h(QueryContent<string>, {
      query: { data: undefined, status: 'error', error: err },
      error: errorRender,
      children: (value) => h('p', {}, value),
    }),
  )
  expect(errorRender).toHaveBeenCalledExactlyOnceWith(err)
  expect(host.querySelector('[role="alert"]')?.textContent).toBe('Offline:undefined')
})
