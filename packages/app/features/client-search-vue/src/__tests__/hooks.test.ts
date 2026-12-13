// @vitest-environment jsdom
/**
 * Unit tests for the Vue client-search composables, ported from
 * `@molecule/app-client-search-react`'s own suite: the same test names, the
 * same assertions, with the reactive arguments Vue follows instead of a
 * re-render.
 *
 * @module
 */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { type EffectScope, effectScope, nextTick, shallowRef } from 'vue'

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

let scope: EffectScope | null = null
afterEach(() => {
  scope?.stop()
  scope = null
  vi.useRealTimers()
})

/**
 * Runs a composable in a detached effect scope, the way a component's setup
 * runs it: what it watches is stopped when the scope stops.
 *
 * @param use - The composable call.
 * @returns Its result.
 */
function run<R>(use: () => R): R {
  scope = effectScope(true)
  return scope.run(use) as R
}

/** A key press as the key handler receives it. */
const key = (k: string, extra: KeyboardEventInit = {}): KeyboardEvent =>
  new KeyboardEvent('keydown', { key: k, cancelable: true, ...extra })

describe('useClientSearchIndex', () => {
  it('builds once per list identity and is null without docs', () => {
    const docs = shallowRef<Doc[] | null>(null)
    const index = run(() => useClientSearchIndex(docs, OPTIONS))
    expect(index.value).toBeNull()
    docs.value = DOCS
    const first = index.value
    expect(first?.size).toBe(3)
    docs.value = DOCS
    expect(index.value).toBe(first)
    docs.value = [...DOCS]
    expect(index.value).not.toBe(first)
  })
})

describe('useClientSearch', () => {
  it('searches on every change, parses filters, and browses on blank text', () => {
    const h = run(() => {
      const index = useClientSearchIndex(DOCS, OPTIONS)
      return useClientSearch(index, { limit: 10 })
    })
    expect(h.hits.value.map((x) => x.id)).toEqual(['1', '2', '3'])
    expect(h.active.value).toBe(false)
    h.setQuery('category:auth google')
    expect(h.query.value).toBe('category:auth google')
    expect(h.parsed.value.filters).toEqual([{ field: 'category', values: ['auth'] }])
    expect(h.hits.value.map((x) => x.id)).toEqual(['2'])
    expect(h.active.value).toBe(true)
    h.clear()
    expect(h.hits.value.length).toBe(3)
  })

  it('starts from the initial query and returns no hits without an index', () => {
    const h = run(() => useClientSearch<Doc>(null, { initialQuery: 'stripe' }))
    expect(h.query.value).toBe('stripe')
    expect(h.hits.value).toEqual([])
  })

  it('debounces when asked', () => {
    vi.useFakeTimers()
    const h = run(() => {
      const index = useClientSearchIndex(DOCS, OPTIONS)
      return useClientSearch(index, { debounceMs: 100 })
    })
    h.setQuery('stripe')
    expect(h.query.value).toBe('stripe')
    expect(h.hits.value.length).toBe(3)
    vi.advanceTimersByTime(120)
    expect(h.hits.value.map((x) => x.id)).toEqual(['3'])
  })
})

describe('useListNavigation', () => {
  it('moves with arrows, wraps, jumps, selects and escapes', () => {
    const onSelect = vi.fn()
    const onEscape = vi.fn()
    const nav = run(() => useListNavigation(() => ({ count: 3, onSelect, onEscape })))
    expect(nav.activeIndex.value).toBe(-1)
    nav.onKeyDown(key('ArrowDown'))
    expect(nav.activeIndex.value).toBe(0)
    nav.onKeyDown(key('ArrowUp'))
    expect(nav.activeIndex.value).toBe(2)
    nav.onKeyDown(key('End'))
    expect(nav.activeIndex.value).toBe(2)
    nav.onKeyDown(key('ArrowDown'))
    expect(nav.activeIndex.value).toBe(0)
    nav.onKeyDown(key('Home'))
    nav.onKeyDown(key('Enter'))
    expect(onSelect).toHaveBeenCalledWith(0)
    nav.onKeyDown(key('Escape'))
    expect(onEscape).toHaveBeenCalled()
    nav.reset()
    expect(nav.activeIndex.value).toBe(-1)
  })

  it('ignores modifier combos and Enter with nothing active, and clamps when the list shrinks', async () => {
    const onSelect = vi.fn()
    const count = shallowRef(3)
    const nav = run(() => useListNavigation(() => ({ count: count.value, onSelect, loop: false })))
    nav.onKeyDown(key('Enter'))
    expect(onSelect).not.toHaveBeenCalled()
    nav.onKeyDown(key('ArrowDown', { metaKey: true }))
    expect(nav.activeIndex.value).toBe(-1)
    nav.onKeyDown(key('End'))
    expect(nav.activeIndex.value).toBe(2)
    nav.onKeyDown(key('ArrowDown'))
    expect(nav.activeIndex.value).toBe(2)
    count.value = 1
    await nextTick()
    expect(nav.activeIndex.value).toBe(0)
    count.value = 0
    await nextTick()
    expect(nav.activeIndex.value).toBe(-1)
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
    expect(nav.activeIndex.value).toBe(-1)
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
    expect(noHomeEnd.activeIndex.value).toBe(-1)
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
    expect(nav.activeIndex.value).toBe(0)
    expect(jDown.defaultPrevented).toBe(true)

    nav.onKeyDown(key('j'))
    expect(nav.activeIndex.value).toBe(1)

    nav.onKeyDown(key('k'))
    expect(nav.activeIndex.value).toBe(0)

    const oSelect = key('o')
    nav.onKeyDown(oSelect)
    expect(onSelect).toHaveBeenCalledWith(0)
    expect(oSelect.defaultPrevented).toBe(true)

    nav.onKeyDown(key('ArrowDown'))
    expect(nav.activeIndex.value).toBe(1)

    const qEsc = key('q')
    nav.onKeyDown(qEsc)
    expect(onEscape).toHaveBeenCalledTimes(1)
    expect(qEsc.defaultPrevented).toBe(true)

    scope?.stop()
    const customOnly = run(() => useListNavigation(() => ({ count: 3, keys: { next: ['n'] } })))
    const arrowEv = key('ArrowDown')
    customOnly.onKeyDown(arrowEv)
    expect(customOnly.activeIndex.value).toBe(-1)
    expect(arrowEv.defaultPrevented).toBe(false)
    customOnly.onKeyDown(key('n'))
    expect(customOnly.activeIndex.value).toBe(0)
  })

  it('listens on document when enabled, skips editable inputs, and cleans up on unmount', () => {
    const onSelect = vi.fn()
    const onEscape = vi.fn()
    const nav = run(() =>
      useListNavigation(() => ({
        count: 3,
        onSelect,
        onEscape,
        keys: { next: ['ArrowDown', 'j'], prev: ['ArrowUp', 'k'], select: ['Enter', 'o'] },
        document: true,
      })),
    )

    const dispatchDoc = (k: string, extra: KeyboardEventInit = {}): KeyboardEvent => {
      const ev = new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...extra })
      document.dispatchEvent(ev)
      return ev
    }

    expect(dispatchDoc('j').defaultPrevented).toBe(true)
    expect(nav.activeIndex.value).toBe(0)
    expect(dispatchDoc('j').defaultPrevented).toBe(true)
    expect(nav.activeIndex.value).toBe(1)
    expect(dispatchDoc('k').defaultPrevented).toBe(true)
    expect(nav.activeIndex.value).toBe(0)
    expect(dispatchDoc('o').defaultPrevented).toBe(true)
    expect(onSelect).toHaveBeenCalledWith(0)

    const prevented = new KeyboardEvent('keydown', { key: 'j', bubbles: true, cancelable: true })
    prevented.preventDefault()
    document.dispatchEvent(prevented)
    expect(nav.activeIndex.value).toBe(0)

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
        expect(nav.activeIndex.value).toBe(0)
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

    scope?.stop()
    scope = null
    expect(dispatchDoc('j').defaultPrevented).toBe(false)
    expect(dispatchDoc('o').defaultPrevented).toBe(false)
    expect(onSelect).toHaveBeenCalledTimes(1)
  })
})
