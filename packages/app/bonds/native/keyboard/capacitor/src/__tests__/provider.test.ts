/**
 * Tests for `@molecule/app-keyboard-capacitor`.
 */

import { describe, expect, it, vi } from 'vitest'

import { createCapacitorKeyboardProvider } from '../provider.js'
import type { CapacitorKeyboardPlugin } from '../types.js'

const createMockPlugin = () => {
  const listeners = new Map<string, Array<(payload?: unknown) => void>>()
  const emit = (event: string, payload?: unknown) => {
    for (const fn of [...(listeners.get(event) ?? [])]) fn(payload)
  }

  const plugin: CapacitorKeyboardPlugin & { emit: typeof emit } = {
    emit,
    show: vi.fn().mockResolvedValue(undefined),
    hide: vi.fn().mockResolvedValue(undefined),
    setAccessoryBarVisible: vi.fn().mockResolvedValue(undefined),
    setScroll: vi.fn().mockResolvedValue(undefined),
    setStyle: vi.fn().mockResolvedValue(undefined),
    setResizeMode: vi.fn().mockResolvedValue(undefined),
    addListener: vi
      .fn()
      .mockImplementation(async (event: string, fn: (payload?: unknown) => void) => {
        const list = listeners.get(event) ?? []
        list.push(fn)
        listeners.set(event, list)
        return {
          remove: vi.fn().mockImplementation(async () => {
            const current = listeners.get(event) ?? []
            const idx = current.indexOf(fn)
            if (idx >= 0) current.splice(idx, 1)
          }),
        }
      }) as CapacitorKeyboardPlugin['addListener'],
  }

  return plugin
}

describe('@molecule/app-keyboard-capacitor', () => {
  it('controls keyboard visibility, configuration, and tracks show/hide height events', async () => {
    const plugin = createMockPlugin()
    const kb = createCapacitorKeyboardProvider({ platform: 'ios', plugin })

    const heights: number[] = []
    const unsub = kb.onHeightChange!((h) => heights.push(h))
    await new Promise((resolve) => setTimeout(resolve, 0))

    plugin.emit('keyboardWillShow', { keyboardHeight: 336 })
    expect(await kb.isVisible()).toBe(true)
    expect((await kb.getState()).height).toBe(336)

    plugin.emit('keyboardWillHide')
    expect(await kb.isVisible()).toBe(false)
    expect(heights).toEqual([336, 0])

    await kb.setResizeMode('body')
    await kb.setStyle('dark')
    await kb.setAccessoryBar({ visible: false })
    await kb.setScroll({ enabled: false })
    expect(plugin.setResizeMode).toHaveBeenCalledWith({ mode: 'body' })
    expect(plugin.setStyle).toHaveBeenCalledWith({ style: 'DARK' })
    expect(plugin.setAccessoryBarVisible).toHaveBeenCalledWith({ isVisible: false })
    expect(plugin.setScroll).toHaveBeenCalledWith({ isDisabled: true })

    await kb.toggle()
    expect(plugin.show).toHaveBeenCalledTimes(1)
    await kb.toggle()
    expect(plugin.hide).toHaveBeenCalledTimes(1)

    expect(await kb.getCapabilities()).toEqual({
      supported: true,
      canShowHide: true,
      canSetResizeMode: true,
      canSetStyle: true,
      canControlAccessoryBar: true,
      canControlScroll: true,
    })

    unsub()
  })
})
