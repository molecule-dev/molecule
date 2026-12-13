/**
 * TanStack Virtual implementation of the molecule VirtualScrollProvider.
 *
 * Wraps `@tanstack/virtual-core` to provide virtual/infinite scrolling
 * through the framework-agnostic virtual scroll interface.
 *
 * @module
 */

import {
  elementScroll,
  measureElement,
  observeElementOffset,
  observeElementRect,
  observeWindowOffset,
  observeWindowRect,
  Virtualizer,
  windowScroll,
} from '@tanstack/virtual-core'

import type {
  ScrollToOptions,
  VirtualItem,
  VirtualScrollInstance,
  VirtualScrollOptions,
  VirtualScrollProvider,
} from '@molecule/app-virtual-scroll'

import type { TanStackVirtualConfig } from './types.js'

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/**
 * Determines whether a scroll target is a Window object (works for the global
 * `window`, iframe windows, and window-like mocks in headless Node tests).
 *
 * @param el - The scroll target to check.
 * @returns `true` if `el` is a Window.
 */
function isWindow(el: unknown): el is Window {
  if (!el || typeof el !== 'object') return false
  if (typeof window !== 'undefined' && el === window) return true
  return 'window' in el && (el as { window?: unknown }).window === el && !('ownerDocument' in el)
}

/** TanStack VirtualItem shape (subset used for conversion). */
interface TanStackVirtualItemLike {
  /** Unique key. */
  key: string | number | bigint
  /** Item index. */
  index: number
  /** Start offset. */
  start: number
  /** End offset. */
  end: number
  /** Item size. */
  size: number
  /** Lane index. */
  lane: number
}

/**
 * Normalizes a VirtualItem from TanStack to our interface (key type narrowing).
 *
 * @param item - The TanStack VirtualItem.
 * @returns A molecule VirtualItem.
 */
function toVirtualItem(item: TanStackVirtualItemLike): VirtualItem {
  return {
    key: typeof item.key === 'bigint' ? Number(item.key) : item.key,
    index: item.index,
    start: item.start,
    end: item.end,
    size: item.size,
    lane: item.lane,
  }
}

// ---------------------------------------------------------------------------
// TanStack Virtual wrapper
// ---------------------------------------------------------------------------

/**
 * Creates a VirtualScrollInstance backed by TanStack Virtual.
 *
 * Window vs element scroll mode is resolved lazily whenever the scroll target
 * changes, so a getter returning `null` on initial mount and `window` (or an
 * `HTMLElement`) once mounted switches modes automatically.
 *
 * @param scrollElement - The scrollable container element, a getter, or Window.
 * @param options - The molecule virtual scroll options.
 * @param config - Optional TanStack-specific configuration.
 * @returns A VirtualScrollInstance wrapping a TanStack Virtualizer.
 */
function createVirtualizerInstance(
  scrollElement: unknown | (() => unknown),
  options: VirtualScrollOptions,
  config: TanStackVirtualConfig = {},
): VirtualScrollInstance {
  const getScrollElement =
    typeof scrollElement === 'function'
      ? (scrollElement as () => Element | Window | null)
      : () => scrollElement as Element | Window | null

  let currentOptions = { ...options }
  let cleanup: (() => void) | undefined
  let mounting = true
  let changedDuringMount = false
  let hasMeasuredNonZeroRect = false

  // Platform-specific observation/scroll dispatchers — TanStack's generics are
  // invariant in TScrollElement, so dispatch at runtime based on the currently
  // resolved scrollElement to support lazy window/element mounting.
  const observeRectDynamic = (
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    inst: Virtualizer<any, Element>,
    cb: (rect: { width: number; height: number }) => void,
  ): (() => void) | void => {
    const el = inst.scrollElement
    if (!el) return
    const guardedCb = (rect: { width: number; height: number }): void => {
      if (rect.width > 0 || rect.height > 0) {
        hasMeasuredNonZeroRect = true
        cb(rect)
        return
      }
      hasMeasuredNonZeroRect = false
      const fallback = currentOptions.initialRect
      if (fallback && (fallback.width > 0 || fallback.height > 0)) {
        cb(fallback)
        return
      }
      cb(rect)
    }
    const innerCleanup = isWindow(el)
      ? observeWindowRect(inst, guardedCb)
      : observeElementRect(inst, guardedCb)
    return () => {
      hasMeasuredNonZeroRect = false
      innerCleanup?.()
    }
  }

  const observeOffsetDynamic = (
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    inst: Virtualizer<any, Element>,
    cb: (offset: number, isScrolling: boolean) => void,
  ): (() => void) | void => {
    const el = inst.scrollElement
    if (!el) return
    return isWindow(el) ? observeWindowOffset(inst, cb) : observeElementOffset(inst, cb)
  }

  const scrollToDynamic = (
    offset: number,
    scrollOpts: { adjustments?: number; behavior?: 'auto' | 'smooth' | 'instant' },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    inst: Virtualizer<any, Element>,
  ): void => {
    const el = inst.scrollElement
    if (isWindow(el)) {
      windowScroll(offset, scrollOpts, inst)
    } else {
      elementScroll(offset, scrollOpts, inst)
    }
  }

  const virtualizer = new Virtualizer<Element | Window, Element>({
    count: options.count,
    getScrollElement,
    estimateSize: options.estimateSize,
    overscan: options.overscan,
    horizontal: options.axis === 'horizontal',
    paddingStart: options.paddingStart,
    paddingEnd: options.paddingEnd,
    scrollMargin: options.scrollMargin,
    initialRect: options.initialRect,
    gap: options.gap,
    lanes: options.lanes,
    isRtl: options.isRtl,
    initialOffset: options.initialOffset,
    getItemKey: options.getItemKey,
    enabled: options.enabled ?? true,
    debug: config.debug,
    isScrollingResetDelay: config.isScrollingResetDelay,
    useScrollendEvent: config.useScrollendEvent,
    onChange: () => {
      if (mounting) changedDuringMount = true
      else currentOptions.onChange?.(instance)
    },
    observeElementRect: observeRectDynamic,
    observeElementOffset: observeOffsetDynamic,
    scrollToFn: scrollToDynamic,
    measureElement,
  })

  // Mount the virtualizer to start observing
  cleanup = virtualizer._didMount()

  // Call _willUpdate to ensure derived state is ready
  virtualizer._willUpdate()

  const instance: VirtualScrollInstance = {
    // -- Query --
    getVirtualItems(): VirtualItem[] {
      virtualizer._willUpdate()
      return virtualizer.getVirtualItems().map(toVirtualItem)
    },

    getTotalSize(): number {
      virtualizer._willUpdate()
      return virtualizer.getTotalSize()
    },

    isScrolling(): boolean {
      return virtualizer.isScrolling
    },

    getScrollOffset(): number {
      virtualizer._willUpdate()
      return virtualizer.scrollOffset ?? 0
    },

    // -- Navigation --
    scrollToIndex(index: number, opts?: ScrollToOptions): void {
      virtualizer._willUpdate()
      virtualizer.scrollToIndex(index, {
        align: opts?.align,
        behavior: opts?.behavior,
      })
    },

    scrollToOffset(offset: number, opts?: ScrollToOptions): void {
      virtualizer._willUpdate()
      virtualizer.scrollToOffset(offset, {
        align: opts?.align,
        behavior: opts?.behavior,
      })
    },

    // -- Measurement --
    measure(): void {
      virtualizer._willUpdate()
      virtualizer.measure()
    },

    measureElement(element: unknown): void {
      virtualizer._willUpdate()
      virtualizer.measureElement(element as Element | null)
    },

    resizeItem(index: number, size: number): void {
      virtualizer.resizeItem(index, size)
    },

    // -- Mutation --
    setCount(count: number): void {
      currentOptions = { ...currentOptions, count }
      virtualizer.setOptions({
        ...virtualizer.options,
        count,
      })
      virtualizer._willUpdate()
    },

    setOptions(newOptions: Partial<VirtualScrollOptions>): void {
      currentOptions = { ...currentOptions, ...newOptions }

      virtualizer.setOptions({
        ...virtualizer.options,
        count: currentOptions.count,
        estimateSize: currentOptions.estimateSize,
        overscan: currentOptions.overscan,
        horizontal: currentOptions.axis === 'horizontal',
        paddingStart: currentOptions.paddingStart,
        paddingEnd: currentOptions.paddingEnd,
        scrollMargin: currentOptions.scrollMargin,
        initialRect: currentOptions.initialRect,
        gap: currentOptions.gap,
        lanes: currentOptions.lanes,
        isRtl: currentOptions.isRtl,
        getItemKey: currentOptions.getItemKey,
        enabled: currentOptions.enabled ?? true,
      })

      if ('initialRect' in newOptions && !hasMeasuredNonZeroRect) {
        virtualizer.scrollRect = newOptions.initialRect ?? null
      }

      virtualizer._willUpdate()
    },

    // -- Lifecycle --
    destroy(): void {
      if (cleanup) {
        cleanup()
        cleanup = undefined
      }
    },
  }

  // Observing a sized element can notify synchronously. Finish mounting before
  // a caller reads items, changes options or destroys the instance.
  mounting = false
  if (changedDuringMount) currentOptions.onChange?.(instance)
  return instance
}

// ---------------------------------------------------------------------------
// Provider
// ---------------------------------------------------------------------------

/**
 * Creates a TanStack Virtual-backed virtual scroll provider.
 *
 * @param config - Optional TanStack-specific configuration.
 * @returns A `VirtualScrollProvider` backed by TanStack Virtual.
 *
 * @example
 * ```typescript
 * import { createTanStackProvider } from '@molecule/app-virtual-scroll-tanstack'
 * import { setProvider } from '@molecule/app-virtual-scroll'
 *
 * setProvider(createTanStackProvider())
 * ```
 */
export function createTanStackProvider(config: TanStackVirtualConfig = {}): VirtualScrollProvider {
  return {
    createVirtualizer(
      scrollElement: unknown | (() => unknown),
      options: VirtualScrollOptions,
    ): VirtualScrollInstance {
      return createVirtualizerInstance(scrollElement, options, config)
    },
  }
}

/** Default TanStack Virtual provider instance. */
export const provider: VirtualScrollProvider = createTanStackProvider()
