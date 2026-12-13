// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'

import { createTestProvider, provider } from '../index.js'

describe('@molecule/app-virtual-scroll-tanstack (jsdom)', () => {
  it('renders visible rows for a real 0x0 jsdom element when initialRect is provided', () => {
    const container = document.createElement('div')
    document.body.appendChild(container)
    expect(container.clientWidth).toBe(0)
    expect(container.clientHeight).toBe(0)

    const instance = provider.createVirtualizer(container, {
      count: 100,
      estimateSize: () => 50,
      overscan: 1,
      initialRect: { width: 800, height: 200 },
    })

    try {
      const items = instance.getVirtualItems()
      // 200px viewport / 50px rows = 0..3 visible, +1 overscan = 0..4
      expect(items.map((item) => item.index)).toEqual([0, 1, 2, 3, 4])
      expect(instance.getTotalSize()).toBe(5000)
    } finally {
      instance.destroy()
      container.remove()
    }
  })

  it('resolves real jsdom window lazily from a getter that initially returns null', () => {
    let target: Window | null = null
    const scrollToSpy = vi.fn()
    Object.defineProperty(window, 'innerWidth', { value: 1024, configurable: true })
    Object.defineProperty(window, 'innerHeight', { value: 250, configurable: true })
    Object.defineProperty(window, 'scrollY', { value: 0, writable: true, configurable: true })
    Object.defineProperty(document.documentElement, 'scrollHeight', {
      value: 5100,
      configurable: true,
    })
    window.scrollTo = scrollToSpy

    const instance = provider.createVirtualizer(() => target, {
      count: 100,
      estimateSize: () => 50,
      scrollMargin: 100,
      overscan: 0,
    })

    try {
      expect(instance.getVirtualItems()).toEqual([])

      target = window
      const items = instance.getVirtualItems()
      // innerHeight=250, scrollMargin=100 -> items 0 (100..150), 1 (150..200), 2 (200..250)
      expect(items.map((item) => item.index)).toEqual([0, 1, 2])
      expect(items[0]).toMatchObject({ index: 0, start: 100, end: 150 })

      window.scrollY = 400
      window.dispatchEvent(new Event('scroll'))
      expect(instance.getScrollOffset()).toBe(400)
      expect(instance.getVirtualItems()[0].index).toBe(6) // 100 + 6*50 = 400

      instance.scrollToOffset(200)
      expect(scrollToSpy).toHaveBeenCalledWith(expect.objectContaining({ top: 200 }))
    } finally {
      instance.destroy()
    }
  })

  it('renders rows deterministically with createTestProvider under jsdom', () => {
    const container = document.createElement('div')
    const testProvider = createTestProvider({ viewport: { width: 800, height: 300 } })
    const instance = testProvider.createVirtualizer(container, {
      count: 200,
      estimateSize: () => 60,
      overscan: 0,
    })

    expect(instance.getVirtualItems().map((item) => item.index)).toEqual([0, 1, 2, 3, 4])
    expect(instance.getTotalSize()).toBe(12000)
  })
})
