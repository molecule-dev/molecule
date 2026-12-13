/**
 * Deterministic test provider for `@molecule/app-virtual-scroll`.
 *
 * Computes visible virtual items against a fixed viewport size without relying
 * on browser layout measurements (`clientHeight`, `ResizeObserver`), so
 * component tests running under jsdom, happy-dom, or Node render rows reliably.
 *
 * @module
 */

import type {
  ScrollToOptions,
  TestVirtualScrollProviderOptions,
  VirtualItem,
  VirtualScrollInstance,
  VirtualScrollOptions,
  VirtualScrollProvider,
} from './types.js'

const DEFAULT_VIEWPORT_WIDTH = 1024
const DEFAULT_VIEWPORT_HEIGHT = 768

/**
 * Binary-searches sorted measurements for the last item whose `start <= offset`.
 *
 * @param items - Measured virtual items in index order.
 * @param offset - Target scroll offset.
 * @returns The nearest item index at or before `offset`.
 */
function findStartIndex(items: VirtualItem[], offset: number): number {
  let low = 0
  let high = items.length - 1
  while (low <= high) {
    const mid = (low + high) >>> 1
    const start = items[mid].start
    if (start < offset) {
      low = mid + 1
    } else if (start > offset) {
      high = mid - 1
    } else {
      return mid
    }
  }
  return low > 0 ? low - 1 : 0
}

/**
 * Creates a deterministic {@link VirtualScrollProvider} intended for unit and
 * component tests (jsdom, happy-dom, Node) where DOM elements report `0x0`
 * dimensions because there is no browser layout engine.
 *
 * @param providerOptions - Optional fixed viewport size (`{ viewport: { width, height } }`).
 * @returns A `VirtualScrollProvider` whose virtualizers compute visible rows deterministically.
 *
 * @example
 * ```typescript
 * import { createTestProvider, setProvider } from '@molecule/app-virtual-scroll'
 *
 * setProvider(createTestProvider({ viewport: { width: 800, height: 400 } }))
 * ```
 */
export function createTestProvider(
  providerOptions?: TestVirtualScrollProviderOptions,
): VirtualScrollProvider {
  const configuredWidth = providerOptions?.viewport?.width
  const configuredHeight = providerOptions?.viewport?.height

  return {
    createVirtualizer(
      _scrollElement: unknown | (() => unknown),
      options: VirtualScrollOptions,
    ): VirtualScrollInstance {
      let currentOptions: VirtualScrollOptions = { ...options }
      let scrollOffset = options.initialOffset ?? 0
      let destroyed = false
      const sizeOverrides = new Map<number, number>()

      const getViewportSize = (): number => {
        if (currentOptions.axis === 'horizontal') {
          return configuredWidth ?? currentOptions.initialRect?.width ?? DEFAULT_VIEWPORT_WIDTH
        }
        return configuredHeight ?? currentOptions.initialRect?.height ?? DEFAULT_VIEWPORT_HEIGHT
      }

      const computeMeasurements = (): VirtualItem[] => {
        if (currentOptions.enabled === false || currentOptions.count <= 0) {
          return []
        }
        const count = currentOptions.count
        const paddingStart = currentOptions.paddingStart ?? 0
        const scrollMargin = currentOptions.scrollMargin ?? 0
        const gap = currentOptions.gap ?? 0
        const lanes = Math.max(1, currentOptions.lanes ?? 1)
        const getItemKey = currentOptions.getItemKey ?? ((index: number) => index)
        const items: VirtualItem[] = []

        if (lanes === 1) {
          let cursor = paddingStart + scrollMargin
          for (let i = 0; i < count; i += 1) {
            const size = sizeOverrides.get(i) ?? currentOptions.estimateSize(i)
            const start = cursor
            const end = start + size
            items.push({
              key: getItemKey(i),
              index: i,
              start,
              end,
              size,
              lane: 0,
            })
            cursor = end + gap
          }
          return items
        }

        const laneEnds = new Array<number>(lanes).fill(paddingStart + scrollMargin)
        const laneUsed = new Array<boolean>(lanes).fill(false)
        for (let i = 0; i < count; i += 1) {
          let bestLane = 0
          for (let l = 1; l < lanes; l += 1) {
            if (laneEnds[l] < laneEnds[bestLane]) {
              bestLane = l
            }
          }
          const size = sizeOverrides.get(i) ?? currentOptions.estimateSize(i)
          const start = laneUsed[bestLane] ? laneEnds[bestLane] + gap : laneEnds[bestLane]
          const end = start + size
          items.push({
            key: getItemKey(i),
            index: i,
            start,
            end,
            size,
            lane: bestLane,
          })
          laneEnds[bestLane] = end
          laneUsed[bestLane] = true
        }
        return items
      }

      const computeTotalSize = (measurements: VirtualItem[]): number => {
        const paddingStart = currentOptions.paddingStart ?? 0
        const paddingEnd = currentOptions.paddingEnd ?? 0
        const scrollMargin = currentOptions.scrollMargin ?? 0
        if (measurements.length === 0) {
          return Math.max(paddingStart - scrollMargin + paddingEnd, 0)
        }
        let maxEnd = 0
        for (const item of measurements) {
          if (item.end > maxEnd) maxEnd = item.end
        }
        return Math.max(maxEnd - scrollMargin + paddingEnd, 0)
      }

      const notify = (): void => {
        if (!destroyed) {
          currentOptions.onChange?.(instance)
        }
      }

      const applyOffset = (targetOffset: number, align: ScrollToOptions['align']): void => {
        const measurements = computeMeasurements()
        const viewportSize = getViewportSize()
        const totalSize = computeTotalSize(measurements)
        const scrollMargin = currentOptions.scrollMargin ?? 0
        const maxOffset = Math.max(0, totalSize + scrollMargin - viewportSize)

        let next = targetOffset
        if (align === 'center') {
          next = targetOffset - viewportSize / 2
        } else if (align === 'end') {
          next = targetOffset - viewportSize
        }
        scrollOffset = Math.max(0, Math.min(next, maxOffset))
        notify()
      }

      const instance: VirtualScrollInstance = {
        getVirtualItems(): VirtualItem[] {
          const measurements = computeMeasurements()
          const viewportSize = getViewportSize()
          if (measurements.length === 0 || viewportSize <= 0) {
            return []
          }

          const lanes = Math.max(1, currentOptions.lanes ?? 1)
          const overscan = currentOptions.overscan ?? 1
          const lastIndex = measurements.length - 1
          const limit = scrollOffset + viewportSize

          if (measurements.length <= lanes) {
            return measurements.slice()
          }

          let startIndex = findStartIndex(measurements, scrollOffset)
          let endIndex = startIndex

          if (lanes === 1) {
            while (endIndex < lastIndex && measurements[endIndex].end < limit) {
              endIndex += 1
            }
          } else {
            const endPerLane = new Array<number>(lanes).fill(0)
            while (endIndex < lastIndex && endPerLane.some((pos) => pos < limit)) {
              const item = measurements[endIndex]
              endPerLane[item.lane] = item.end
              endIndex += 1
            }
            const startPerLane = new Array<number>(lanes).fill(limit)
            while (startIndex >= 0 && startPerLane.some((pos) => pos >= scrollOffset)) {
              const item = measurements[startIndex]
              startPerLane[item.lane] = item.start
              startIndex -= 1
            }
            startIndex = Math.max(0, startIndex - (startIndex % lanes))
            endIndex = Math.min(lastIndex, endIndex + (lanes - 1 - (endIndex % lanes)))
          }

          const overscanCount = overscan * lanes
          const from = Math.max(0, startIndex - overscanCount)
          const to = Math.min(lastIndex, endIndex + overscanCount)
          return measurements.slice(from, to + 1)
        },

        getTotalSize(): number {
          return computeTotalSize(computeMeasurements())
        },

        isScrolling(): boolean {
          return false
        },

        getScrollOffset(): number {
          return scrollOffset
        },

        scrollToIndex(index: number, scrollOptions?: ScrollToOptions): void {
          const measurements = computeMeasurements()
          if (measurements.length === 0) return
          const clampedIndex = Math.max(0, Math.min(index, measurements.length - 1))
          const item = measurements[clampedIndex]
          const viewportSize = getViewportSize()
          const align = scrollOptions?.align ?? 'auto'

          let target = item.start
          if (align === 'center') {
            target = item.start + item.size / 2 - viewportSize / 2
          } else if (align === 'end') {
            target = item.end - viewportSize
          } else if (align === 'auto') {
            if (item.start < scrollOffset) {
              target = item.start
            } else if (item.end > scrollOffset + viewportSize) {
              target = item.end - viewportSize
            } else {
              target = scrollOffset
            }
          }

          const totalSize = computeTotalSize(measurements)
          const scrollMargin = currentOptions.scrollMargin ?? 0
          const maxOffset = Math.max(0, totalSize + scrollMargin - viewportSize)
          scrollOffset = Math.max(0, Math.min(target, maxOffset))
          notify()
        },

        scrollToOffset(offset: number, scrollOptions?: ScrollToOptions): void {
          applyOffset(offset, scrollOptions?.align ?? 'start')
        },

        measure(): void {
          sizeOverrides.clear()
          notify()
        },

        measureElement(_element: unknown): void {
          // No DOM layout engine in deterministic test mode.
        },

        resizeItem(index: number, size: number): void {
          if (index < 0 || index >= currentOptions.count) return
          sizeOverrides.set(index, size)
          notify()
        },

        setCount(count: number): void {
          currentOptions = { ...currentOptions, count }
          notify()
        },

        setOptions(newOptions: Partial<VirtualScrollOptions>): void {
          currentOptions = { ...currentOptions, ...newOptions }
          notify()
        },

        destroy(): void {
          destroyed = true
        },
      }

      return instance
    },
  }
}
