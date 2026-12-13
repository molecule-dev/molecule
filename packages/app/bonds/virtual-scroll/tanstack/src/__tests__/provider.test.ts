import { describe, expect, it, vi } from 'vitest'

import type { VirtualScrollOptions } from '@molecule/app-virtual-scroll'

import { createTanStackProvider, createTestProvider, provider } from '../index.js'

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function createOptions(overrides: Partial<VirtualScrollOptions> = {}): VirtualScrollOptions {
  return {
    count: 1000,
    estimateSize: () => 50,
    ...overrides,
  }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('@molecule/app-virtual-scroll-tanstack', () => {
  describe('provider conformance', () => {
    it('exports a typed provider with createVirtualizer method', () => {
      expect(provider).toBeDefined()
      expect(typeof provider.createVirtualizer).toBe('function')
    })

    it('createTanStackProvider returns a VirtualScrollProvider', () => {
      const p = createTanStackProvider()
      expect(typeof p.createVirtualizer).toBe('function')
    })

    it('createTanStackProvider accepts config options', () => {
      const p = createTanStackProvider({
        debug: false,
        isScrollingResetDelay: 200,
        useScrollendEvent: false,
      })
      expect(typeof p.createVirtualizer).toBe('function')
    })
  })

  describe('virtualizer creation (headless / null scroll element)', () => {
    it('creates a virtualizer with null scroll element', () => {
      const instance = provider.createVirtualizer(null, createOptions())
      expect(instance).toBeDefined()
      expect(typeof instance.getVirtualItems).toBe('function')
      expect(typeof instance.getTotalSize).toBe('function')
      expect(typeof instance.scrollToIndex).toBe('function')
      expect(typeof instance.scrollToOffset).toBe('function')
      expect(typeof instance.measure).toBe('function')
      expect(typeof instance.measureElement).toBe('function')
      expect(typeof instance.resizeItem).toBe('function')
      expect(typeof instance.setCount).toBe('function')
      expect(typeof instance.setOptions).toBe('function')
      expect(typeof instance.destroy).toBe('function')
    })

    it('creates a virtualizer with getter returning null', () => {
      const instance = provider.createVirtualizer(() => null, createOptions())
      expect(instance).toBeDefined()
    })

    it('getTotalSize returns estimated total for all items', () => {
      const instance = provider.createVirtualizer(
        null,
        createOptions({ count: 100, estimateSize: () => 40 }),
      )
      expect(instance.getTotalSize()).toBe(4000)
    })

    it('getTotalSize accounts for gap between items', () => {
      const instance = provider.createVirtualizer(
        null,
        createOptions({ count: 10, estimateSize: () => 50, gap: 10 }),
      )
      // 10 items * 50px + 9 gaps * 10px = 590
      expect(instance.getTotalSize()).toBe(590)
    })

    it('getTotalSize accounts for paddingStart and paddingEnd', () => {
      const instance = provider.createVirtualizer(
        null,
        createOptions({
          count: 5,
          estimateSize: () => 50,
          paddingStart: 20,
          paddingEnd: 30,
        }),
      )
      // 5 * 50 + 20 + 30 = 300
      expect(instance.getTotalSize()).toBe(300)
    })

    it('isScrolling returns false initially', () => {
      const instance = provider.createVirtualizer(null, createOptions())
      expect(instance.isScrolling()).toBe(false)
    })

    it('getScrollOffset returns 0 initially', () => {
      const instance = provider.createVirtualizer(null, createOptions())
      expect(instance.getScrollOffset()).toBe(0)
    })
  })

  describe('setCount', () => {
    it('updates the total count and recalculates total size', () => {
      const instance = provider.createVirtualizer(
        null,
        createOptions({ count: 100, estimateSize: () => 50 }),
      )
      expect(instance.getTotalSize()).toBe(5000)

      instance.setCount(200)
      expect(instance.getTotalSize()).toBe(10000)
    })

    it('handles count reduction', () => {
      const instance = provider.createVirtualizer(
        null,
        createOptions({ count: 100, estimateSize: () => 50 }),
      )
      instance.setCount(10)
      expect(instance.getTotalSize()).toBe(500)
    })

    it('handles zero count', () => {
      const instance = provider.createVirtualizer(
        null,
        createOptions({ count: 100, estimateSize: () => 50 }),
      )
      instance.setCount(0)
      expect(instance.getTotalSize()).toBe(0)
    })
  })

  describe('setOptions', () => {
    it('updates options and recalculates', () => {
      const instance = provider.createVirtualizer(
        null,
        createOptions({ count: 100, estimateSize: () => 50 }),
      )
      expect(instance.getTotalSize()).toBe(5000)

      instance.setOptions({ count: 50 })
      expect(instance.getTotalSize()).toBe(2500)
    })

    it('can update overscan', () => {
      const instance = provider.createVirtualizer(null, createOptions({ overscan: 2 }))
      expect(() => instance.setOptions({ overscan: 10 })).not.toThrow()
    })
  })

  describe('navigation methods', () => {
    it('scrollToIndex does not throw in headless mode', () => {
      const instance = provider.createVirtualizer(null, createOptions())
      expect(() => instance.scrollToIndex(50)).not.toThrow()
      expect(() =>
        instance.scrollToIndex(50, { align: 'center', behavior: 'smooth' }),
      ).not.toThrow()
    })

    it('scrollToOffset does not throw in headless mode', () => {
      const instance = provider.createVirtualizer(null, createOptions())
      expect(() => instance.scrollToOffset(500)).not.toThrow()
      expect(() => instance.scrollToOffset(500, { align: 'start' })).not.toThrow()
    })
  })

  describe('measurement methods', () => {
    it('measure does not throw', () => {
      const instance = provider.createVirtualizer(null, createOptions())
      expect(() => instance.measure()).not.toThrow()
    })

    it('measureElement does not throw with null', () => {
      const instance = provider.createVirtualizer(null, createOptions())
      expect(() => instance.measureElement(null)).not.toThrow()
    })

    it('resizeItem does not throw', () => {
      const instance = provider.createVirtualizer(null, createOptions())
      expect(() => instance.resizeItem(0, 60)).not.toThrow()
    })
  })

  describe('onChange callback', () => {
    it('provides a usable virtualizer for the first measured viewport', () => {
      const element = Object.assign(new EventTarget(), {
        ownerDocument: { defaultView: globalThis },
        clientWidth: 200,
        clientHeight: 100,
        scrollTop: 0,
      })
      const sizes: number[] = []
      const instance = provider.createVirtualizer(
        element,
        createOptions({ onChange: (mounted) => sizes.push(mounted.getTotalSize()) }),
      )
      try {
        expect(sizes).toContain(50_000)
        expect(instance.getVirtualItems().length).toBeGreaterThan(0)
      } finally {
        instance.destroy()
      }
    })

    it('accepts onChange in options', () => {
      const onChange = vi.fn()
      const instance = provider.createVirtualizer(null, createOptions({ onChange }))
      expect(instance).toBeDefined()
    })

    it('can attach and remove the change listener after mounting', () => {
      const instance = provider.createVirtualizer(null, createOptions())
      const onChange = vi.fn()
      instance.setOptions({ onChange })
      instance.measure()
      expect(onChange).toHaveBeenCalledWith(instance)
      onChange.mockClear()
      instance.setOptions({ onChange: undefined })
      instance.measure()
      expect(onChange).not.toHaveBeenCalled()
      instance.destroy()
    })
  })

  describe('custom getItemKey', () => {
    it('accepts a custom key extractor', () => {
      const instance = provider.createVirtualizer(
        null,
        createOptions({
          getItemKey: (index) => `item-${index}`,
        }),
      )
      expect(instance).toBeDefined()
    })
  })

  describe('axis configuration', () => {
    it('creates a horizontal virtualizer', () => {
      const instance = provider.createVirtualizer(null, createOptions({ axis: 'horizontal' }))
      expect(instance).toBeDefined()
      expect(instance.getTotalSize()).toBe(50000) // 1000 * 50
    })

    it('defaults to vertical', () => {
      const instance = provider.createVirtualizer(null, createOptions())
      expect(instance).toBeDefined()
    })
  })

  describe('lanes (masonry)', () => {
    it('creates a virtualizer with multiple lanes', () => {
      const instance = provider.createVirtualizer(null, createOptions({ lanes: 3 }))
      expect(instance).toBeDefined()
    })
  })

  describe('destroy', () => {
    it('cleans up without throwing', () => {
      const instance = provider.createVirtualizer(null, createOptions())
      expect(() => instance.destroy()).not.toThrow()
    })

    it('double destroy does not throw', () => {
      const instance = provider.createVirtualizer(null, createOptions())
      instance.destroy()
      expect(() => instance.destroy()).not.toThrow()
    })
  })

  describe('variable size items', () => {
    it('calculates total size with variable item sizes', () => {
      const sizes = [30, 50, 70, 40, 60]
      const instance = provider.createVirtualizer(
        null,
        createOptions({
          count: 5,
          estimateSize: (index) => sizes[index],
        }),
      )
      // 30 + 50 + 70 + 40 + 60 = 250
      expect(instance.getTotalSize()).toBe(250)
    })
  })

  describe('scrollMargin and initialRect', () => {
    it('forwards scrollMargin in constructor and setOptions', () => {
      const instance = provider.createVirtualizer(
        null,
        createOptions({
          count: 10,
          estimateSize: () => 50,
          scrollMargin: 200,
          initialRect: { width: 600, height: 350 },
          overscan: 0,
        }),
      )

      const initialItems = instance.getVirtualItems()
      expect(initialItems.length).toBeGreaterThan(0)
      expect(initialItems[0]).toMatchObject({ index: 0, start: 200, end: 250 })
      expect(instance.getTotalSize()).toBe(500)

      instance.setOptions({ scrollMargin: 120 })
      const updatedItems = instance.getVirtualItems()
      expect(updatedItems[0]).toMatchObject({ index: 0, start: 120, end: 170 })
      expect(instance.getTotalSize()).toBe(500)
      instance.destroy()
    })

    it('renders visible rows when a jsdom-like scroll element reports 0x0 and initialRect is supplied', () => {
      // Simulate jsdom/happy-dom element with no layout engine (clientWidth/clientHeight === 0).
      const zeroSizedElement = Object.assign(new EventTarget(), {
        ownerDocument: { defaultView: globalThis },
        clientWidth: 0,
        clientHeight: 0,
        scrollTop: 0,
        scrollLeft: 0,
        scrollTo: vi.fn(),
      })

      const instance = provider.createVirtualizer(
        zeroSizedElement,
        createOptions({
          count: 100,
          estimateSize: () => 50,
          overscan: 0,
          initialRect: { width: 800, height: 250 },
        }),
      )

      try {
        // 250px viewport / 50px rows => indices 0..4 rendered even though element rect is 0x0.
        const items = instance.getVirtualItems()
        expect(items.map((item) => item.index)).toEqual([0, 1, 2, 3, 4])

        // Updating initialRect via setOptions adjusts the visible window immediately.
        instance.setOptions({ initialRect: { width: 800, height: 100 } })
        expect(instance.getVirtualItems().map((item) => item.index)).toEqual([0, 1])
      } finally {
        instance.destroy()
      }
    })

    it('prefers real non-zero element measurements over initialRect', () => {
      const sizedElement = Object.assign(new EventTarget(), {
        ownerDocument: { defaultView: globalThis },
        clientWidth: 400,
        clientHeight: 100,
        scrollTop: 0,
        scrollLeft: 0,
        scrollTo: vi.fn(),
      })

      const instance = provider.createVirtualizer(
        sizedElement,
        createOptions({
          count: 100,
          estimateSize: () => 50,
          overscan: 0,
          initialRect: { width: 800, height: 500 },
        }),
      )

      try {
        // Real clientHeight=100 wins over initialRect.height=500 -> 2 rows (0, 1).
        expect(instance.getVirtualItems().map((item) => item.index)).toEqual([0, 1])
      } finally {
        instance.destroy()
      }
    })
  })

  describe('lazy window vs element scroll mode resolution', () => {
    it('switches into window scroll mode when a getter resolves from null to window after creation', () => {
      const fakeWindow = Object.assign(new EventTarget(), {
        innerWidth: 1024,
        innerHeight: 200,
        scrollX: 0,
        scrollY: 0,
        document: {
          documentElement: {
            scrollHeight: 5100,
            scrollWidth: 1024,
          },
        },
        scrollTo: vi.fn(),
        setTimeout: globalThis.setTimeout.bind(globalThis),
        clearTimeout: globalThis.clearTimeout.bind(globalThis),
        requestAnimationFrame: vi.fn(() => 1),
        cancelAnimationFrame: vi.fn(),
      }) as EventTarget & {
        window?: unknown
        innerWidth: number
        innerHeight: number
        scrollX: number
        scrollY: number
        document: { documentElement: { scrollHeight: number; scrollWidth: number } }
        scrollTo: ReturnType<typeof vi.fn>
        setTimeout: typeof setTimeout
        clearTimeout: typeof clearTimeout
        requestAnimationFrame: ReturnType<typeof vi.fn>
        cancelAnimationFrame: ReturnType<typeof vi.fn>
      }
      fakeWindow.window = fakeWindow

      let currentTarget: unknown = null
      const onChange = vi.fn()
      const instance = provider.createVirtualizer(
        () => currentTarget,
        createOptions({
          count: 100,
          estimateSize: () => 50,
          overscan: 0,
          scrollMargin: 100,
          onChange,
        }),
      )

      try {
        // Initially null -> no rows rendered without initialRect.
        expect(instance.getVirtualItems()).toEqual([])

        // Mount window lazily after virtualizer creation.
        currentTarget = fakeWindow
        const itemsAtTop = instance.getVirtualItems()
        // innerHeight=200, scrollMargin=100 -> items 0 (100..150) and 1 (150..200) visible.
        expect(itemsAtTop.length).toBeGreaterThan(0)
        expect(itemsAtTop[0]).toMatchObject({ index: 0, start: 100, end: 150 })

        // Scrolling the window updates offset via observeWindowOffset (scrollY, not scrollTop).
        fakeWindow.scrollY = 500
        fakeWindow.dispatchEvent(new Event('scroll'))
        expect(instance.getScrollOffset()).toBe(500)
        expect(instance.getVirtualItems()[0].index).toBe(8) // 100 + 8*50 = 500

        // Programmatic scroll routes to window.scrollTo.
        instance.scrollToOffset(300)
        expect(fakeWindow.scrollTo).toHaveBeenCalledWith(expect.objectContaining({ top: 300 }))
      } finally {
        instance.destroy()
      }
    })

    it('switches cleanly from null to an HTMLElement container once mounted', () => {
      let currentTarget: unknown = null
      const instance = provider.createVirtualizer(
        () => currentTarget,
        createOptions({
          count: 100,
          estimateSize: () => 50,
          overscan: 0,
        }),
      )

      const scrollEl = Object.assign(new EventTarget(), {
        ownerDocument: { defaultView: globalThis },
        clientWidth: 300,
        clientHeight: 150,
        scrollTop: 0,
        scrollLeft: 0,
        scrollTo: vi.fn(),
      })

      try {
        expect(instance.getVirtualItems()).toEqual([])
        currentTarget = scrollEl
        expect(instance.getVirtualItems().map((item) => item.index)).toEqual([0, 1, 2])

        scrollEl.scrollTop = 250
        scrollEl.dispatchEvent(new Event('scroll'))
        expect(instance.getScrollOffset()).toBe(250)
        expect(instance.getVirtualItems()[0].index).toBe(5)
      } finally {
        instance.destroy()
      }
    })
  })

  describe('createTestProvider re-export', () => {
    it('re-exports createTestProvider for deterministic jsdom/Node tests', () => {
      const testProvider = createTestProvider({ viewport: { width: 640, height: 200 } })
      const instance = testProvider.createVirtualizer(null, {
        count: 50,
        estimateSize: () => 50,
        overscan: 0,
      })

      expect(instance.getVirtualItems().map((item) => item.index)).toEqual([0, 1, 2, 3])
      expect(instance.getTotalSize()).toBe(2500)
    })
  })
})
