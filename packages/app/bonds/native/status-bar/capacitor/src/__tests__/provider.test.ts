/**
 * Tests for `@molecule/app-status-bar-capacitor`.
 */

import { describe, expect, it, vi } from 'vitest'

import { createCapacitorStatusBarProvider } from '../provider.js'
import type { CapacitorStatusBarPlugin } from '../types.js'

const createMockPlugin = (): CapacitorStatusBarPlugin => ({
  setStyle: vi.fn().mockResolvedValue(undefined),
  setBackgroundColor: vi.fn().mockResolvedValue(undefined),
  show: vi.fn().mockResolvedValue(undefined),
  hide: vi.fn().mockResolvedValue(undefined),
  setOverlaysWebView: vi.fn().mockResolvedValue(undefined),
  getInfo: vi.fn().mockResolvedValue({
    visible: true,
    style: 'DARK',
    color: '#0f172a',
    overlays: true,
  }),
})

describe('@molecule/app-status-bar-capacitor', () => {
  it('translates Molecule content styles to Capacitor background styles and applies configure()', async () => {
    const plugin = createMockPlugin()
    const statusBar = createCapacitorStatusBarProvider({ platform: 'android', plugin })

    await statusBar.configure({
      backgroundColor: '#0f172a',
      style: 'light',
      overlaysWebView: true,
      visible: true,
    })

    expect(plugin.setBackgroundColor).toHaveBeenCalledWith({ color: '#0f172a' })
    expect(plugin.setStyle).toHaveBeenCalledWith({ style: 'DARK' })
    expect(plugin.setOverlaysWebView).toHaveBeenCalledWith({ overlay: true })
    expect(plugin.show).toHaveBeenCalledWith({ animation: 'NONE' })

    await statusBar.setStyle('dark')
    expect(plugin.setStyle).toHaveBeenLastCalledWith({ style: 'LIGHT' })

    const state = await statusBar.getState()
    expect(state).toEqual({
      visible: true,
      style: 'light',
      backgroundColor: '#0f172a',
      overlaysWebView: true,
      height: 0,
    })
  })

  it('reports accurate platform capabilities for iOS, Android, and web', async () => {
    const plugin = createMockPlugin()
    expect(
      await createCapacitorStatusBarProvider({ platform: 'ios', plugin }).getCapabilities(),
    ).toEqual({
      supported: true,
      canSetBackgroundColor: false,
      canSetStyle: true,
      canSetVisibility: true,
      canSetOverlay: true,
      supportsAnimation: true,
    })
    expect(
      await createCapacitorStatusBarProvider({ platform: 'android', plugin }).getCapabilities(),
    ).toEqual({
      supported: true,
      canSetBackgroundColor: true,
      canSetStyle: true,
      canSetVisibility: true,
      canSetOverlay: true,
      supportsAnimation: false,
    })
    expect(
      await createCapacitorStatusBarProvider({ platform: 'web', plugin }).getCapabilities(),
    ).toEqual({
      supported: false,
      canSetBackgroundColor: false,
      canSetStyle: false,
      canSetVisibility: false,
      canSetOverlay: false,
      supportsAnimation: false,
    })
  })
})
