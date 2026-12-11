/**
 * Tests for `@molecule/app-haptics-capacitor`.
 */

import { describe, expect, it, vi } from 'vitest'

import { createCapacitorHapticsProvider } from '../provider.js'
import type { CapacitorHapticsPlugin } from '../types.js'

describe('@molecule/app-haptics-capacitor', () => {
  it('delegates impact, notification, selection, vibrate, and custom patterns to Capacitor Haptics', async () => {
    const plugin: CapacitorHapticsPlugin = {
      impact: vi.fn().mockResolvedValue(undefined),
      notification: vi.fn().mockResolvedValue(undefined),
      vibrate: vi.fn().mockResolvedValue(undefined),
      selectionStart: vi.fn().mockResolvedValue(undefined),
      selectionChanged: vi.fn().mockResolvedValue(undefined),
      selectionEnd: vi.fn().mockResolvedValue(undefined),
    }

    const haptics = createCapacitorHapticsProvider({ plugin })

    await haptics.impact('rigid')
    expect(plugin.impact).toHaveBeenCalledWith({ style: 'HEAVY' })

    await haptics.impact('soft')
    expect(plugin.impact).toHaveBeenCalledWith({ style: 'LIGHT' })

    await haptics.notification('warning')
    expect(plugin.notification).toHaveBeenCalledWith({ type: 'WARNING' })

    await haptics.selection()
    expect(plugin.selectionStart).toHaveBeenCalledTimes(1)
    expect(plugin.selectionChanged).toHaveBeenCalledTimes(1)
    expect(plugin.selectionEnd).toHaveBeenCalledTimes(1)

    await haptics.vibrate(150)
    expect(plugin.vibrate).toHaveBeenCalledWith({ duration: 150 })

    await haptics.playPattern([
      { type: 'impact', style: 'light' },
      { type: 'pause', duration: 1 },
      { type: 'impact', style: 'heavy' },
    ])
    expect(plugin.impact).toHaveBeenCalledTimes(4)

    expect(await haptics.isSupported()).toBe(true)
    expect(await haptics.getCapabilities()).toEqual({
      supported: true,
      impactFeedback: true,
      notificationFeedback: true,
      selectionFeedback: true,
      customPatterns: true,
    })
  })
})
