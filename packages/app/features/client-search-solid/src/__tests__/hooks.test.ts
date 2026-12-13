// @vitest-environment jsdom
/**
 * Unit tests for the Solid client-search primitives, ported from
 * `@molecule/app-client-search-react`'s own suite: the same test names, the
 * same assertions, with a signal standing in for a re-render.
 *
 * @module
 */
import { createRoot, createSignal } from 'solid-js'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import { setProvider } from '@molecule/app-client-search'
import { provider } from '@molecule/app-client-search-minisearch'

import { useClientSearch } from '../useClientSearch.js'
import { useClientSearchIndex } from '../useClientSearchIndex.js'
import { useListNavigation } from '../useListNavigation.js'

interface Doc extends Record<string, unknown> {
  id: string
  name: string
  category: string
}

const DOCS: Doc[] = [
  { id: '1', name: 'auth sessions', category: 'auth' },
  { id: '2', name: 'oauth google', category: 'auth' },
  { id: '3', name: 'stripe payments', category: 'payments' },
]
const OPTIONS = { idField: 'id', fields: ['name'], filterFields: ['category'] }

beforeAll(() => {
  setProvider(provider)
})

const roots: Array<() => void> = []
afterEach(() => {
  for (const dispose of roots.splice(0)) dispose()
  vi.useRealTimers()
})

/**
 * Runs a primitive in a reactive root, the way a component body runs it: what
 * it memoizes and effects it creates are disposed when the root is.
 *
 * @param use - The primitive call.
 * @returns Its result.
 */
function run<R>(use: () => R): R {
  let value!: R
  roots.push(
    createRoot((dispose) => {
      value = use()
      return dispose
    }),
  )
  return value
}

/** A key press as the key handler receives it. */
const key = (k: string, extra: KeyboardEventInit = {}): KeyboardEvent =>
  new KeyboardEvent('keydown', { key: k, cancelable: true, ...extra })

describe('useClientSearchIndex', () => {
  it('builds once per list identity and is null without docs', () => {
    const [docs, setDocs] = createSignal<Doc[] | null>(null)
    const index = run(() => useClientSearchIndex(docs, OPTIONS))
    expect(index()).toBeNull()
    setDocs(() => DOCS)
    const first = index()
    expect(first?.size).toBe(3)
    setDocs(() => DOCS)
    expect(index()).toBe(first)
    setDocs(() => [...DOCS])
    expect(index()).not.toBe(first)
  })
})

describe('useClientSearch', () => {
  it('searches on every change, parses filters, and browses on blank text', () => {
    const h = run(() => {
      const index = useClientSearchIndex(DOCS, OPTIONS)
      return useClientSearch(index, { limit: 10 })
    })
    expect(h.hits().map((x) => x.id)).toEqual(['1', '2', '3'])
    expect(h.active()).toBe(false)
    h.setQuery('category:auth google')
    expect(h.query()).toBe('category:auth google')
    expect(h.parsed().filters).toEqual([{ field: 'category', values: ['auth'] }])
    expect(h.hits().map((x) => x.id)).toEqual(['2'])
    expect(h.active()).toBe(true)
    h.clear()
    expect(h.hits().length).toBe(3)
  })

  it('starts from the initial query and returns no hits without an index', () => {
    const h = run(() => useClientSearch<Doc>(null, { initialQuery: 'stripe' }))
    expect(h.query()).toBe('stripe')
    expect(h.hits()).toEqual([])
  })

  it('debounces when asked', () => {
    vi.useFakeTimers()
    const h = run(() => {
      const index = useClientSearchIndex(DOCS, OPTIONS)
      return useClientSearch(index, { debounceMs: 100 })
    })
    h.setQuery('stripe')
    expect(h.query()).toBe('stripe')
    expect(h.hits().length).toBe(3)
    vi.advanceTimersByTime(120)
    expect(h.hits().map((x) => x.id)).toEqual(['3'])
  })
})

describe('useListNavigation', () => {
  it('moves with arrows, wraps, jumps, selects and escapes', () => {
    const onSelect = vi.fn()
    const onEscape = vi.fn()
    const nav = run(() => useListNavigation(() => ({ count: 3, onSelect, onEscape })))
    expect(nav.activeIndex()).toBe(-1)
    nav.onKeyDown(key('ArrowDown'))
    expect(nav.activeIndex()).toBe(0)
    nav.onKeyDown(key('ArrowUp'))
    expect(nav.activeIndex()).toBe(2)
    nav.onKeyDown(key('End'))
    expect(nav.activeIndex()).toBe(2)
    nav.onKeyDown(key('ArrowDown'))
    expect(nav.activeIndex()).toBe(0)
    nav.onKeyDown(key('Home'))
    nav.onKeyDown(key('Enter'))
    expect(onSelect).toHaveBeenCalledWith(0)
    nav.onKeyDown(key('Escape'))
    expect(onEscape).toHaveBeenCalled()
    nav.reset()
    expect(nav.activeIndex()).toBe(-1)
  })

  it('ignores modifier combos and Enter with nothing active, and clamps when the list shrinks', () => {
    const onSelect = vi.fn()
    const [count, setCount] = createSignal(3)
    const nav = run(() => useListNavigation(() => ({ count: count(), onSelect, loop: false })))
    nav.onKeyDown(key('Enter'))
    expect(onSelect).not.toHaveBeenCalled()
    nav.onKeyDown(key('ArrowDown', { metaKey: true }))
    expect(nav.activeIndex()).toBe(-1)
    nav.onKeyDown(key('End'))
    expect(nav.activeIndex()).toBe(2)
    nav.onKeyDown(key('ArrowDown'))
    expect(nav.activeIndex()).toBe(2)
    setCount(1)
    expect(nav.activeIndex()).toBe(0)
    setCount(0)
    expect(nav.activeIndex()).toBe(-1)
  })

  it('supports homeEnd opt-out, skips Home/End in textareas, and handles selectOnTab and selectFirstOnEnter', () => {
    const onSelect = vi.fn()
    const nav = run(() =>
      useListNavigation(() => ({
        count: 3,
        onSelect,
        selectOnTab: true,
        selectFirstOnEnter: true,
      })),
    )
    const ta = document.createElement('textarea')
    ta.addEventListener('keydown', nav.onKeyDown)
    const homeInTa = key('Home')
    const endInTa = key('End')
    ta.dispatchEvent(homeInTa)
    ta.dispatchEvent(endInTa)
    expect(nav.activeIndex()).toBe(-1)
    expect(homeInTa.defaultPrevented).toBe(false)
    expect(endInTa.defaultPrevented).toBe(false)

    nav.onKeyDown(key('Enter'))
    expect(onSelect).toHaveBeenLastCalledWith(0)
    nav.onKeyDown(key('Tab'))
    expect(onSelect).toHaveBeenLastCalledWith(0)

    const shiftTab = key('Tab', { shiftKey: true })
    nav.onKeyDown(shiftTab)
    expect(onSelect).toHaveBeenCalledTimes(2)
    expect(shiftTab.defaultPrevented).toBe(false)

    const noHomeEnd = run(() => useListNavigation(() => ({ count: 3, homeEnd: false })))
    const homeEv = key('Home')
    noHomeEnd.onKeyDown(homeEv)
    expect(noHomeEnd.activeIndex()).toBe(-1)
    expect(homeEv.defaultPrevented).toBe(false)
  })

  it('supports custom navigation keys', () => {
    const onSelect = vi.fn()
    const onEscape = vi.fn()
    const nav = run(() =>
      useListNavigation(() => ({
        count: 3,
        onSelect,
        onEscape,
        keys: {
          next: ['ArrowDown', 'j'],
          prev: ['ArrowUp', 'k'],
          select: ['Enter', 'o'],
          escape: ['Escape', 'q'],
        },
      })),
    )
    const jDown = key('j')
    nav.onKeyDown(jDown)
    expect(nav.activeIndex()).toBe(0)
    expect(jDown.defaultPrevented).toBe(true)

    nav.onKeyDown(key('j'))
    expect(nav.activeIndex()).toBe(1)

    nav.onKeyDown(key('k'))
    expect(nav.activeIndex()).toBe(0)

    const oSelect = key('o')
    nav.onKeyDown(oSelect)
    expect(onSelect).toHaveBeenCalledWith(0)
    expect(oSelect.defaultPrevented).toBe(true)

    nav.onKeyDown(key('ArrowDown'))
    expect(nav.activeIndex()).toBe(1)

    const qEsc = key('q')
    nav.onKeyDown(qEsc)
    expect(onEscape).toHaveBeenCalledTimes(1)
    expect(qEsc.defaultPrevented).toBe(true)

    const customOnly = run(() => useListNavigation(() => ({ count: 3, keys: { next: ['n'] } })))
    const arrowEv = key('ArrowDown')
    customOnly.onKeyDown(arrowEv)
    expect(customOnly.activeIndex()).toBe(-1)
    expect(arrowEv.defaultPrevented).toBe(false)
    customOnly.onKeyDown(key('n'))
    expect(customOnly.activeIndex()).toBe(0)
  })

  it('listens on document when enabled, skips editable inputs, and cleans up on unmount', () => {
    const onSelect = vi.fn()
    const onEscape = vi.fn()
    let disposeRoot!: () => void
    const nav = createRoot((dispose) => {
      disposeRoot = dispose
      roots.push(dispose)
      return useListNavigation(() => ({
        count: 3,
        onSelect,
        onEscape,
        keys: { next: ['ArrowDown', 'j'], prev: ['ArrowUp', 'k'], select: ['Enter', 'o'] },
        document: true,
      }))
    })

    const dispatchDoc = (k: string, extra: KeyboardEventInit = {}): KeyboardEvent => {
      const ev = new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...extra })
      document.dispatchEvent(ev)
      return ev
    }

    expect(dispatchDoc('j').defaultPrevented).toBe(true)
    expect(nav.activeIndex()).toBe(0)
    expect(dispatchDoc('j').defaultPrevented).toBe(true)
    expect(nav.activeIndex()).toBe(1)
    expect(dispatchDoc('k').defaultPrevented).toBe(true)
    expect(nav.activeIndex()).toBe(0)
    expect(dispatchDoc('o').defaultPrevented).toBe(true)
    expect(onSelect).toHaveBeenCalledWith(0)

    const prevented = new KeyboardEvent('keydown', { key: 'j', bubbles: true, cancelable: true })
    prevented.preventDefault()
    document.dispatchEvent(prevented)
    expect(nav.activeIndex()).toBe(0)

    const input = document.createElement('input')
    const textarea = document.createElement('textarea')
    const select = document.createElement('select')
    const editable = document.createElement('div')
    editable.setAttribute('contenteditable', 'true')
    document.body.append(input, textarea, select, editable)
    try {
      for (const el of [input, textarea, select, editable]) {
        const ev = new KeyboardEvent('keydown', { key: 'j', bubbles: true, cancelable: true })
        el.dispatchEvent(ev)
        expect(ev.defaultPrevented).toBe(false)
        expect(nav.activeIndex()).toBe(0)
      }

      const escInInput = new KeyboardEvent('keydown', {
        key: 'Escape',
        bubbles: true,
        cancelable: true,
      })
      input.dispatchEvent(escInInput)
      expect(escInInput.defaultPrevented).toBe(true)
      expect(onEscape).toHaveBeenCalledTimes(1)
    } finally {
      input.remove()
      textarea.remove()
      select.remove()
      editable.remove()
    }

    disposeRoot()
    expect(dispatchDoc('j').defaultPrevented).toBe(false)
    expect(dispatchDoc('o').defaultPrevented).toBe(false)
    expect(onSelect).toHaveBeenCalledTimes(1)
  })
})
