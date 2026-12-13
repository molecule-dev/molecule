import type { KeyboardEvent as ReactKeyboardEvent } from 'react'
import { act, createElement, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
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

let root: Root | null = null
afterEach(() => {
  if (root) act(() => root!.unmount())
  root = null
})

/** Renders a hook and returns a getter for its latest value plus a rerender. */
function renderHook<R>(use: () => R): {
  value: () => R
  rerender: () => void
  unmount: () => void
} {
  let latest: R
  let force = () => {}
  function Probe() {
    const [, tick] = useState(0)
    force = () => tick((n) => n + 1)
    latest = use()
    return null
  }
  const container = document.createElement('div')
  const ownRoot = createRoot(container)
  root = ownRoot
  act(() => ownRoot.render(createElement(Probe)))
  return {
    value: () => latest,
    rerender: () => act(() => force()),
    unmount: () => {
      act(() => ownRoot.unmount())
      if (root === ownRoot) root = null
    },
  }
}

const key = (k: string, extra: Partial<ReactKeyboardEvent> = {}) =>
  ({
    key: k,
    altKey: false,
    ctrlKey: false,
    metaKey: false,
    preventDefault: vi.fn(),
    ...extra,
  }) as unknown as ReactKeyboardEvent

describe('useClientSearchIndex', () => {
  it('builds once per list identity and is null without docs', () => {
    let docs: Doc[] | null = null
    const h = renderHook(() => useClientSearchIndex(docs, OPTIONS))
    expect(h.value()).toBeNull()
    docs = DOCS
    h.rerender()
    const first = h.value()
    expect(first?.size).toBe(3)
    h.rerender()
    expect(h.value()).toBe(first)
    docs = [...DOCS]
    h.rerender()
    expect(h.value()).not.toBe(first)
  })
})

describe('useClientSearch', () => {
  it('searches on every change, parses filters, and browses on blank text', () => {
    const h = renderHook(() => {
      const index = useClientSearchIndex(DOCS, OPTIONS)
      return useClientSearch(index, { limit: 10 })
    })
    expect(h.value().hits.map((x) => x.id)).toEqual(['1', '2', '3'])
    expect(h.value().active).toBe(false)
    act(() => h.value().setQuery('category:auth google'))
    expect(h.value().query).toBe('category:auth google')
    expect(h.value().parsed.filters).toEqual([{ field: 'category', values: ['auth'] }])
    expect(h.value().hits.map((x) => x.id)).toEqual(['2'])
    expect(h.value().active).toBe(true)
    act(() => h.value().clear())
    expect(h.value().hits.length).toBe(3)
  })

  it('starts from the initial query and returns no hits without an index', () => {
    const h = renderHook(() => useClientSearch<Doc>(null, { initialQuery: 'stripe' }))
    expect(h.value().query).toBe('stripe')
    expect(h.value().hits).toEqual([])
  })

  it('debounces when asked', () => {
    vi.useFakeTimers()
    try {
      const h = renderHook(() => {
        const index = useClientSearchIndex(DOCS, OPTIONS)
        return useClientSearch(index, { debounceMs: 100 })
      })
      act(() => h.value().setQuery('stripe'))
      expect(h.value().query).toBe('stripe')
      expect(h.value().hits.length).toBe(3)
      act(() => {
        vi.advanceTimersByTime(120)
      })
      expect(h.value().hits.map((x) => x.id)).toEqual(['3'])
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('useListNavigation', () => {
  it('moves with arrows, wraps, jumps, selects and escapes', () => {
    const onSelect = vi.fn()
    const onEscape = vi.fn()
    const h = renderHook(() => useListNavigation({ count: 3, onSelect, onEscape }))
    expect(h.value().activeIndex).toBe(-1)
    act(() => h.value().onKeyDown(key('ArrowDown')))
    expect(h.value().activeIndex).toBe(0)
    act(() => h.value().onKeyDown(key('ArrowUp')))
    expect(h.value().activeIndex).toBe(2)
    act(() => h.value().onKeyDown(key('End')))
    expect(h.value().activeIndex).toBe(2)
    act(() => h.value().onKeyDown(key('ArrowDown')))
    expect(h.value().activeIndex).toBe(0)
    act(() => h.value().onKeyDown(key('Home')))
    act(() => h.value().onKeyDown(key('Enter')))
    expect(onSelect).toHaveBeenCalledWith(0)
    act(() => h.value().onKeyDown(key('Escape')))
    expect(onEscape).toHaveBeenCalled()
    act(() => h.value().reset())
    expect(h.value().activeIndex).toBe(-1)
  })

  it('ignores modifier combos and Enter with nothing active, and clamps when the list shrinks', () => {
    const onSelect = vi.fn()
    let count = 3
    const h = renderHook(() => useListNavigation({ count, onSelect, loop: false }))
    act(() => h.value().onKeyDown(key('Enter')))
    expect(onSelect).not.toHaveBeenCalled()
    act(() => h.value().onKeyDown(key('ArrowDown', { metaKey: true })))
    expect(h.value().activeIndex).toBe(-1)
    act(() => h.value().onKeyDown(key('End')))
    expect(h.value().activeIndex).toBe(2)
    act(() => h.value().onKeyDown(key('ArrowDown')))
    expect(h.value().activeIndex).toBe(2)
    count = 1
    h.rerender()
    expect(h.value().activeIndex).toBe(0)
    count = 0
    h.rerender()
    expect(h.value().activeIndex).toBe(-1)
  })

  it('supports homeEnd opt-out, skips Home/End in textareas, and handles selectOnTab and selectFirstOnEnter', () => {
    const onSelect = vi.fn()
    const h = renderHook(() =>
      useListNavigation({ count: 3, onSelect, selectOnTab: true, selectFirstOnEnter: true }),
    )
    const ta = document.createElement('textarea')
    const homeInTa = key('Home', { target: ta })
    const endInTa = key('End', { target: ta })
    act(() => h.value().onKeyDown(homeInTa))
    act(() => h.value().onKeyDown(endInTa))
    expect(h.value().activeIndex).toBe(-1)
    expect(homeInTa.preventDefault).not.toHaveBeenCalled()
    expect(endInTa.preventDefault).not.toHaveBeenCalled()

    // selectFirstOnEnter selects index 0 on Enter and Tab when activeIndex is -1.
    act(() => h.value().onKeyDown(key('Enter')))
    expect(onSelect).toHaveBeenLastCalledWith(0)
    act(() => h.value().onKeyDown(key('Tab')))
    expect(onSelect).toHaveBeenLastCalledWith(0)

    // Shift+Tab never triggers selection.
    const shiftTab = key('Tab', { shiftKey: true })
    act(() => h.value().onKeyDown(shiftTab))
    expect(onSelect).toHaveBeenCalledTimes(2)
    expect(shiftTab.preventDefault).not.toHaveBeenCalled()

    // homeEnd: false leaves Home/End untouched on any target.
    const hNoHomeEnd = renderHook(() => useListNavigation({ count: 3, homeEnd: false }))
    const homeEv = key('Home')
    act(() => hNoHomeEnd.value().onKeyDown(homeEv))
    expect(hNoHomeEnd.value().activeIndex).toBe(-1)
    expect(homeEv.preventDefault).not.toHaveBeenCalled()
  })

  it('supports custom navigation keys', () => {
    const onSelect = vi.fn()
    const onEscape = vi.fn()
    const h = renderHook(() =>
      useListNavigation({
        count: 3,
        onSelect,
        onEscape,
        keys: {
          next: ['ArrowDown', 'j'],
          prev: ['ArrowUp', 'k'],
          select: ['Enter', 'o'],
          escape: ['Escape', 'q'],
        },
      }),
    )
    const jDown = key('j')
    act(() => h.value().onKeyDown(jDown))
    expect(h.value().activeIndex).toBe(0)
    expect(jDown.preventDefault).toHaveBeenCalled()

    act(() => h.value().onKeyDown(key('j')))
    expect(h.value().activeIndex).toBe(1)

    act(() => h.value().onKeyDown(key('k')))
    expect(h.value().activeIndex).toBe(0)

    const oSelect = key('o')
    act(() => h.value().onKeyDown(oSelect))
    expect(onSelect).toHaveBeenCalledWith(0)
    expect(oSelect.preventDefault).toHaveBeenCalled()

    act(() => h.value().onKeyDown(key('ArrowDown')))
    expect(h.value().activeIndex).toBe(1)

    const qEsc = key('q')
    act(() => h.value().onKeyDown(qEsc))
    expect(onEscape).toHaveBeenCalledTimes(1)
    expect(qEsc.preventDefault).toHaveBeenCalled()

    // Replacing a key list stops matching the omitted default.
    h.unmount()
    const hCustomOnly = renderHook(() => useListNavigation({ count: 3, keys: { next: ['n'] } }))
    const arrowEv = key('ArrowDown')
    act(() => hCustomOnly.value().onKeyDown(arrowEv))
    expect(hCustomOnly.value().activeIndex).toBe(-1)
    expect(arrowEv.preventDefault).not.toHaveBeenCalled()
    act(() => hCustomOnly.value().onKeyDown(key('n')))
    expect(hCustomOnly.value().activeIndex).toBe(0)
  })

  it('listens on document when enabled, skips editable inputs, and cleans up on unmount', () => {
    const onSelect = vi.fn()
    const onEscape = vi.fn()
    const h = renderHook(() =>
      useListNavigation({
        count: 3,
        onSelect,
        onEscape,
        keys: { next: ['ArrowDown', 'j'], prev: ['ArrowUp', 'k'], select: ['Enter', 'o'] },
        document: true,
      }),
    )

    const dispatchDoc = (k: string, extra: KeyboardEventInit = {}): KeyboardEvent => {
      const ev = new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...extra })
      act(() => {
        document.dispatchEvent(ev)
      })
      return ev
    }

    expect(dispatchDoc('j').defaultPrevented).toBe(true)
    expect(h.value().activeIndex).toBe(0)
    expect(dispatchDoc('j').defaultPrevented).toBe(true)
    expect(h.value().activeIndex).toBe(1)
    expect(dispatchDoc('k').defaultPrevented).toBe(true)
    expect(h.value().activeIndex).toBe(0)
    expect(dispatchDoc('o').defaultPrevented).toBe(true)
    expect(onSelect).toHaveBeenCalledWith(0)

    // Already-prevented events are skipped.
    const prevented = new KeyboardEvent('keydown', { key: 'j', bubbles: true, cancelable: true })
    prevented.preventDefault()
    act(() => {
      document.dispatchEvent(prevented)
    })
    expect(h.value().activeIndex).toBe(0)

    // Editable targets (INPUT, TEXTAREA, SELECT, contentEditable) suppress non-Escape keys.
    const input = document.createElement('input')
    const textarea = document.createElement('textarea')
    const select = document.createElement('select')
    const editable = document.createElement('div')
    editable.setAttribute('contenteditable', 'true')
    document.body.append(input, textarea, select, editable)
    try {
      for (const el of [input, textarea, select, editable]) {
        const ev = new KeyboardEvent('keydown', { key: 'j', bubbles: true, cancelable: true })
        act(() => {
          el.dispatchEvent(ev)
        })
        expect(ev.defaultPrevented).toBe(false)
        expect(h.value().activeIndex).toBe(0)
      }

      // Escape still fires while focus is inside an editable element.
      const escInInput = new KeyboardEvent('keydown', {
        key: 'Escape',
        bubbles: true,
        cancelable: true,
      })
      act(() => {
        input.dispatchEvent(escInInput)
      })
      expect(escInInput.defaultPrevented).toBe(true)
      expect(onEscape).toHaveBeenCalledTimes(1)
    } finally {
      input.remove()
      textarea.remove()
      select.remove()
      editable.remove()
    }

    // Unmounting removes the document listener.
    h.unmount()
    const afterUnmount = dispatchDoc('j')
    expect(afterUnmount.defaultPrevented).toBe(false)
    expect(dispatchDoc('o').defaultPrevented).toBe(false)
    expect(onSelect).toHaveBeenCalledTimes(1)
  })
})
