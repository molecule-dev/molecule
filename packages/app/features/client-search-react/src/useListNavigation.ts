/**
 * Keyboard movement through a list of results.
 *
 * @module
 */

import type { KeyboardEvent as ReactKeyboardEvent } from 'react'
import { useCallback, useState } from 'react'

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

  const onKeyDown = useCallback(
    (event: ReactKeyboardEvent) => {
      if (event.altKey || event.ctrlKey || event.metaKey) return
      const allowHomeEnd = homeEnd ?? !isTextareaTarget(event.target)
      const resolveSelectIndex = (): number =>
        activeIndex >= 0 && activeIndex < count
          ? activeIndex
          : selectFirstOnEnter && count > 0
            ? 0
            : -1
      switch (event.key) {
        case 'ArrowDown':
          if (!count) return
          event.preventDefault()
          setActiveIndex((i) => (i + 1 >= count ? (loop ? 0 : count - 1) : i + 1))
          break
        case 'ArrowUp':
          if (!count) return
          event.preventDefault()
          setActiveIndex((i) => (i <= 0 ? (loop ? count - 1 : 0) : i - 1))
          break
        case 'Home':
          if (!count || !allowHomeEnd) return
          event.preventDefault()
          setActiveIndex(0)
          break
        case 'End':
          if (!count || !allowHomeEnd) return
          event.preventDefault()
          setActiveIndex(count - 1)
          break
        case 'Enter': {
          const targetIndex = resolveSelectIndex()
          if (targetIndex >= 0 && onSelect) {
            event.preventDefault()
            onSelect(targetIndex)
          }
          break
        }
        case 'Tab': {
          if (!selectOnTab || event.shiftKey) return
          const targetIndex = resolveSelectIndex()
          if (targetIndex >= 0 && onSelect) {
            event.preventDefault()
            onSelect(targetIndex)
          }
          break
        }
        case 'Escape':
          if (onEscape) {
            event.preventDefault()
            onEscape()
          }
          break
        default:
      }
    },
    [count, loop, activeIndex, onSelect, onEscape, homeEnd, selectOnTab, selectFirstOnEnter],
  )

  const reset = useCallback(() => setActiveIndex(-1), [])
  return { activeIndex, setActiveIndex, onKeyDown, reset }
}
