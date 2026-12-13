/**
 * Keyboard movement through a list of results.
 *
 * @module
 */

import type { KeyboardEvent as ReactKeyboardEvent } from 'react'
import { useCallback, useEffect, useState } from 'react'

import { useEffectEvent } from '@molecule/app-react/render'

const DEFAULT_NEXT_KEYS: readonly string[] = ['ArrowDown']
const DEFAULT_PREV_KEYS: readonly string[] = ['ArrowUp']
const DEFAULT_SELECT_KEYS: readonly string[] = ['Enter']
const DEFAULT_ESCAPE_KEYS: readonly string[] = ['Escape']

/**
 * Moves a highlight past the end of a list of `count` items to its last item,
 * or to none (`-1`) when the list is empty.
 *
 * @param index - The highlighted index.
 * @param count - The number of items.
 * @returns The index within the list.
 */
function clampToCount(index: number, count: number): number {
  return index >= count ? (count ? count - 1 : -1) : index
}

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

/** Key names that drive {@link useListNavigation}. */
export interface ListNavigationKeys {
  /** Keys that move the active item forward. Defaults to `['ArrowDown']`. */
  next?: readonly string[]

  /** Keys that move the active item backward. Defaults to `['ArrowUp']`. */
  prev?: readonly string[]

  /** Keys that select the active item. Defaults to `['Enter']`. */
  select?: readonly string[]

  /** Keys that trigger `onEscape`. Defaults to `['Escape']`. */
  escape?: readonly string[]
}

/** Options for {@link useListNavigation}. */
export interface UseListNavigationOptions {
  /** How many items there are. The active index is clamped to it. */
  count: number

  /** Called with the active index on Enter (and Tab when `selectOnTab` is true). */
  onSelect?: (index: number) => void

  /** Called on Escape (e.g. clear the input or close the panel). */
  onEscape?: () => void

  /** Wrap from the last item to the first and back. Defaults to `true`. */
  loop?: boolean

  /** The index active before any key is pressed. `-1` (the default) means none. */
  initialIndex?: number

  /**
   * Handle `Home`/`End` keys to jump to the first/last item. Defaults to `true`
   * except inside `<textarea>` elements (where `Home`/`End` preserve cursor
   * navigation unless explicitly set to `true`). Set `false` to leave `Home`/`End`
   * untouched in any input.
   */
  homeEnd?: boolean

  /** Also trigger `onSelect` on unshifted `Tab`. Defaults to `false`. */
  selectOnTab?: boolean

  /**
   * When `true` and `activeIndex === -1` on a non-empty list, `Enter` (and `Tab`
   * when `selectOnTab` is true) selects the first item (`0`). Defaults to `false`.
   */
  selectFirstOnEnter?: boolean

  /** Custom key names for next, previous, select, and escape actions. */
  keys?: ListNavigationKeys

  /**
   * When `true`, attach a `keydown` listener on `document` that forwards events
   * to `onKeyDown` (skipping `defaultPrevented` events and non-Escape keys while
   * focus is in an editable element) and remove it on cleanup. Defaults to `false`.
   */
  document?: boolean
}

/** What {@link useListNavigation} returns. */
export interface ListNavigation {
  /** The active item, or `-1`. */
  activeIndex: number

  /** Sets the active item (e.g. on pointer hover). */
  setActiveIndex: (index: number) => void

  /** Attach to the input (or the list) as `onKeyDown`. */
  onKeyDown: (event: ReactKeyboardEvent) => void

  /** Back to no active item. */
  reset: () => void
}

/**
 * Arrow keys move the active item, Home/End jump, Enter selects it, Escape
 * calls back. The index resets when the list length changes so a stale
 * highlight never outlives its results.
 *
 * @param options - The list size and callbacks.
 * @returns The active index and the key handler.
 */
export function useListNavigation(options: UseListNavigationOptions): ListNavigation {
  const {
    count,
    onSelect,
    onEscape,
    loop = true,
    initialIndex = -1,
    homeEnd,
    selectOnTab = false,
    selectFirstOnEnter = false,
    keys,
    document: attachToDocument = false,
  } = options
  const [activeIndex, setActiveIndex] = useState(() => clampToCount(initialIndex, count))

  // When the list changes length, a highlight past its end moves to the last
  // item (or to none). This happens during render, React's pattern for state
  // adjusted to a changed prop; between length changes `setActiveIndex` is
  // taken as given, as the other frameworks' list navigation does.
  const [clampedCount, setClampedCount] = useState(count)
  if (clampedCount !== count) {
    setClampedCount(count)
    setActiveIndex((index) => clampToCount(index, count))
  }

  const handleKeyDown = useCallback(
    (event: ReactKeyboardEvent | KeyboardEvent) => {
      if (event.altKey || event.ctrlKey || event.metaKey) return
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
        setActiveIndex((i) => (i + 1 >= count ? (loop ? 0 : count - 1) : i + 1))
      } else if (prevKeys.includes(event.key)) {
        if (!count) return
        event.preventDefault()
        setActiveIndex((i) => (i <= 0 ? (loop ? count - 1 : 0) : i - 1))
      } else if (event.key === 'Home') {
        if (!count || !allowHomeEnd) return
        event.preventDefault()
        setActiveIndex(0)
      } else if (event.key === 'End') {
        if (!count || !allowHomeEnd) return
        event.preventDefault()
        setActiveIndex(count - 1)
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
    },
    [count, loop, activeIndex, onSelect, onEscape, homeEnd, selectOnTab, selectFirstOnEnter, keys],
  )

  const onDocumentKeyDown = useEffectEvent((event: KeyboardEvent) => {
    if (event.defaultPrevented) return
    const target = event.target && event.target !== document ? event.target : document.activeElement
    if (event.key !== 'Escape' && isEditableTarget(target)) return
    handleKeyDown(event)
  })

  useEffect(() => {
    if (!attachToDocument || typeof document === 'undefined') return
    const listener = (event: KeyboardEvent): void => onDocumentKeyDown(event)
    document.addEventListener('keydown', listener)
    return () => document.removeEventListener('keydown', listener)
  }, [attachToDocument])

  const reset = useCallback(() => setActiveIndex(-1), [])
  return { activeIndex, setActiveIndex, onKeyDown: handleKeyDown, reset }
}
