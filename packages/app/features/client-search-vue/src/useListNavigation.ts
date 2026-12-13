/**
 * Keyboard movement through a list of results.
 *
 * @module
 */

import { type MaybeRefOrGetter, shallowRef, toValue, watch } from 'vue'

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
 * @param options - The list size and callbacks, or a ref/getter of them.
 * @returns The active index (a ref) and the key handler.
 */
export function useListNavigation(
  options: MaybeRefOrGetter<UseListNavigationOptions>,
): ListNavigation {
  const read = (): UseListNavigationOptions => toValue(options)
  const activeIndex = shallowRef(read().initialIndex ?? -1)

  // Clamp to the list: a shrink never leaves the highlight past the last row.
  watch(
    () => read().count,
    (count) => {
      if (activeIndex.value >= count) activeIndex.value = count ? count - 1 : -1
    },
    { immediate: true },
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
    const resolveSelectIndex = (): number =>
      activeIndex.value >= 0 && activeIndex.value < count
        ? activeIndex.value
        : selectFirstOnEnter && count > 0
          ? 0
          : -1
    if (nextKeys.includes(event.key)) {
      if (!count) return
      event.preventDefault()
      activeIndex.value =
        activeIndex.value + 1 >= count ? (loop ? 0 : count - 1) : activeIndex.value + 1
    } else if (prevKeys.includes(event.key)) {
      if (!count) return
      event.preventDefault()
      activeIndex.value = activeIndex.value <= 0 ? (loop ? count - 1 : 0) : activeIndex.value - 1
    } else if (event.key === 'Home') {
      if (!count || !allowHomeEnd) return
      event.preventDefault()
      activeIndex.value = 0
    } else if (event.key === 'End') {
      if (!count || !allowHomeEnd) return
      event.preventDefault()
      activeIndex.value = count - 1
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

  watch(
    () => read().document ?? false,
    (attachToDocument, _prev, onCleanup) => {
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
    { immediate: true },
  )

  return {
    activeIndex,
    setActiveIndex: (index: number): void => {
      activeIndex.value = index
    },
    onKeyDown,
    reset: (): void => {
      activeIndex.value = -1
    },
  }
}
