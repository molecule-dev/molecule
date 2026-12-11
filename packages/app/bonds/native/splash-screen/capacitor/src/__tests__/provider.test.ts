/**
 * Tests for `@molecule/app-splash-screen-capacitor`.
 */

import { describe, expect, it, vi } from 'vitest'

import { createCapacitorSplashScreenProvider } from '../provider.js'
import type { CapacitorSplashScreenPlugin } from '../types.js'

describe('@molecule/app-splash-screen-capacitor', () => {
  it('shows, hides, tracks visibility, and applies configured fade defaults', async () => {
    const plugin: CapacitorSplashScreenPlugin = {
      show: vi.fn().mockResolvedValue(undefined),
      hide: vi.fn().mockResolvedValue(undefined),
    }

    const splash = createCapacitorSplashScreenProvider({ plugin })
    await splash.configure!({ fadeOutDuration: 300, autoHide: false })

    await splash.show({ fadeInDuration: 150 })
    expect(plugin.show).toHaveBeenCalledWith({
      autoHide: false,
      showDuration: undefined,
      fadeInDuration: 150,
      fadeOutDuration: 300,
    })
    expect(await splash.isVisible()).toBe(true)
    expect(await splash.getState()).toEqual({ visible: true, animating: false })

    await splash.hide()
    expect(plugin.hide).toHaveBeenCalledWith({ fadeOutDuration: 300 })
    expect(await splash.isVisible()).toBe(false)

    expect(await splash.getCapabilities()).toEqual({
      supported: true,
      spinnerSupported: true,
      configurable: true,
      dynamicBackground: false,
    })
  })
})
