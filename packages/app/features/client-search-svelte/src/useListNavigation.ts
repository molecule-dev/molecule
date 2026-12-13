/**
 * Keyboard movement through a list of results.
 *
 * @module
 */

import { onDestroy } from 'svelte'
import { type Readable, writable } from 'svelte/store'

import type { OptionsInput } from './inputs.js'
import { readValue, toStore } from './store.js'
import type { ListNavigation, UseListNavigationOptions } from './types.js'

const DEFAULT_NEXT_KEYS: readonly string[] = ['ArrowDown']
const DEFAULT_PREV_KEYS: readonly string[] = ['ArrowUp']
const DEFAULT_SELECT_KEYS: readonly string[] = ['Enter']
const DEFAULT_ESCAPE_KEYS: readonly string[] = ['Escape']

/** Returns `true` when the key event originated in a `<textarea>`. */
function isTextareaTarget(target: EventTarget | null): boolean {
  return (
    Boolean(target) &&
    typeof target === 'object' &&
    (target as { tagName?: string }).tagName?.toUpperCase() === 'TEXTAREA'
  )
}

/**
 * Returns `true` when `target` is an editable form control (`INPUT`,
 * `TEXTAREA`, `SELECT`) or a `contentEditable` element.
 *
 * @param target - The DOM event target or active element.
 * @returns `true` if typing into `target` should suppress document-level list keys.
 */
function isEditableTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== 'object') return false
  const el = target as {
    tagName?: string
    isContentEditable?: boolean
    contentEditable?: string
    getAttribute?: (name: string) => string | null
  }
  if (el.isContentEditable) return true
  if (el.isContentEditable === undefined) {
    const ce = el.contentEditable ?? el.getAttribute?.('contenteditable')
    if (ce === '' || ce?.toLowerCase() === 'true' || ce?.toLowerCase() === 'plaintext-only') {
      return true
    }
  }
  const tag = el.tagName?.toUpperCase()
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT'
}

/**
 * Arrow keys move the active item, Home/End jump, Enter selects it, Escape
 * calls back. The index resets when the list length changes so a stale
 * highlight never outlives its results.
 *
 * @param options - The list size and callbacks, or a store of them.
 * @returns A store of the active index and the key handler.
 */
export function useListNavigation(
  options: OptionsInput<UseListNavigationOptions>,
): Readable<ListNavigation> {
  let activeIndex = readValue(options).initialIndex ?? -1
  let count = readValue(options).count
  const state = writable<ListNavigation>({
    activeIndex,
    setActiveIndex: (index: number) => setActiveIndex(index),
    onKeyDown: (event: KeyboardEvent) => onKeyDown(event),
    reset: () => reset(),
  })

  /** Publishes the current index. */
  function publish(): void {
    state.update((current) => ({ ...current, activeIndex }))
  }

  /**
   * Sets the active item; returns nothing, as React's dispatch call does.
   *
   * @param index - The item to activate.
   */
  function setActiveIndex(index: number): void {
    activeIndex = index
    publish()
  }

  /** Back to no active item. */
  function reset(): void {
    activeIndex = -1
    publish()
  }

  /**
   * Moves the highlight through a list of `count` items.
   *
   * @param event - The key press.
   */
  function onKeyDown(event: KeyboardEvent): void {
    if (event.altKey || event.ctrlKey || event.metaKey) return
    const {
      onSelect,
      onEscape,
      loop = true,
      homeEnd,
      selectOnTab = false,
      selectFirstOnEnter = false,
      keys,
    } = readValue(options)
    const nextKeys = keys?.next ?? DEFAULT_NEXT_KEYS
    const prevKeys = keys?.prev ?? DEFAULT_PREV_KEYS
    const selectKeys = keys?.select ?? DEFAULT_SELECT_KEYS
    const escapeKeys = keys?.escape ?? DEFAULT_ESCAPE_KEYS
    const allowHomeEnd = homeEnd ?? !isTextareaTarget(event.target)
    const resolveSelectIndex = (): number =>
      activeIndex >= 0 && activeIndex < count
        ? activeIndex
        : selectFirstOnEnter && count > 0
          ? 0
          : -1
    if (nextKeys.includes(event.key)) {
      if (!count) return
      event.preventDefault()
      activeIndex = activeIndex + 1 >= count ? (loop ? 0 : count - 1) : activeIndex + 1
      publish()
    } else if (prevKeys.includes(event.key)) {
      if (!count) return
      event.preventDefault()
      activeIndex = activeIndex <= 0 ? (loop ? count - 1 : 0) : activeIndex - 1
      publish()
    } else if (event.key === 'Home') {
      if (!count || !allowHomeEnd) return
      event.preventDefault()
      activeIndex = 0
      publish()
    } else if (event.key === 'End') {
      if (!count || !allowHomeEnd) return
      event.preventDefault()
      activeIndex = count - 1
      publish()
    } else if (selectKeys.includes(event.key)) {
      const targetIndex = resolveSelectIndex()
      if (targetIndex >= 0 && onSelect) {
        event.preventDefault()
        onSelect(targetIndex)
      }
    } else if (event.key === 'Tab') {
      if (!selectOnTab || event.shiftKey) return
      const targetIndex = resolveSelectIndex()
      if (targetIndex >= 0 && onSelect) {
        event.preventDefault()
        onSelect(targetIndex)
      }
    } else if (escapeKeys.includes(event.key)) {
      if (onEscape) {
        event.preventDefault()
        onEscape()
      }
    }
  }

  let stopDocumentListener: (() => void) | null = null

  /**
   * Attaches or detaches the document keydown listener to match `enabled`.
   *
   * @param enabled - Whether document-level listening is enabled.
   */
  function syncDocumentListener(enabled: boolean): void {
    if (enabled && !stopDocumentListener && typeof document !== 'undefined') {
      const listener = (event: KeyboardEvent): void => {
        if (event.defaultPrevented) return
        const target =
          event.target && event.target !== document ? event.target : document.activeElement
        if (event.key !== 'Escape' && isEditableTarget(target)) return
        onKeyDown(event)
      }
      document.addEventListener('keydown', listener)
      stopDocumentListener = () => document.removeEventListener('keydown', listener)
    } else if (!enabled && stopDocumentListener) {
      stopDocumentListener()
      stopDocumentListener = null
    }
  }

  // Clamp to the list: a shrink never leaves the highlight past the last row.
  const stop = toStore(options).subscribe((next) => {
    count = next.count
    if (activeIndex >= count) {
      activeIndex = count ? count - 1 : -1
      publish()
    }
    syncDocumentListener(Boolean(next.document))
  })
  onDestroy(() => {
    stop()
    syncDocumentListener(false)
  })
  return { subscribe: state.subscribe }
}
