/**
 * Keyboard movement through a list of results.
 *
 * @module
 */

import { type Accessor, createEffect, createSignal, on, onCleanup } from 'solid-js'

import { readValue } from './accessor.js'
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
 * @param options - The list size and callbacks, or an accessor of them.
 * @returns The active index (an accessor) and the key handler.
 */
export function useListNavigation(
  options: UseListNavigationOptions | Accessor<UseListNavigationOptions>,
): ListNavigation {
  const read = (): UseListNavigationOptions => readValue(options)
  const [activeIndex, setActiveIndex] = createSignal(read().initialIndex ?? -1)

  // Clamp to the list: a shrink never leaves the highlight past the last row.
  createEffect(
    on(
      () => read().count,
      (count) => {
        if (activeIndex() >= count) setActiveIndex(count ? count - 1 : -1)
      },
      { defer: false },
    ),
  )

  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.altKey || event.ctrlKey || event.metaKey) return
    const {
      count,
      onSelect,
      onEscape,
      loop = true,
      homeEnd,
      selectOnTab = false,
      selectFirstOnEnter = false,
      keys,
    } = read()
    const nextKeys = keys?.next ?? DEFAULT_NEXT_KEYS
    const prevKeys = keys?.prev ?? DEFAULT_PREV_KEYS
    const selectKeys = keys?.select ?? DEFAULT_SELECT_KEYS
    const escapeKeys = keys?.escape ?? DEFAULT_ESCAPE_KEYS
    const allowHomeEnd = homeEnd ?? !isTextareaTarget(event.target)
    const resolveSelectIndex = (): number => {
      const current = activeIndex()
      return current >= 0 && current < count ? current : selectFirstOnEnter && count > 0 ? 0 : -1
    }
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
  }

  createEffect(
    on(
      () => read().document ?? false,
      (attachToDocument) => {
        if (!attachToDocument || typeof document === 'undefined') return
        const listener = (event: KeyboardEvent): void => {
          if (event.defaultPrevented) return
          const target =
            event.target && event.target !== document ? event.target : document.activeElement
          if (event.key !== 'Escape' && isEditableTarget(target)) return
          onKeyDown(event)
        }
        document.addEventListener('keydown', listener)
        onCleanup(() => document.removeEventListener('keydown', listener))
      },
    ),
  )

  return {
    activeIndex,
    // The exposed setters return nothing, as React's `Dispatch` calls do.
    setActiveIndex: (index: number): void => {
      setActiveIndex(index)
    },
    onKeyDown,
    reset: (): void => {
      setActiveIndex(-1)
    },
  }
}
