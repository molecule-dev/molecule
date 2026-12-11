/**
 * Tests for `@molecule/app-badge-capacitor`.
 */

import { describe, expect, it, vi } from 'vitest'

import { createCapacitorBadgeProvider } from '../provider.js'
import type { CapacitorBadgePlugin } from '../types.js'

describe('@molecule/app-badge-capacitor', () => {
  it('manages unread badge counts, permissions, and state through @capawesome/capacitor-badge', async () => {
    let count = 0
    const plugin: CapacitorBadgePlugin = {
      get: vi.fn().mockImplementation(async () => ({ count })),
      set: vi.fn().mockImplementation(async ({ count: next }) => {
        count = next
      }),
      increase: vi.fn().mockImplementation(async () => {
        count += 1
      }),
      decrease: vi.fn().mockImplementation(async () => {
        count = Math.max(0, count - 1)
      }),
      clear: vi.fn().mockImplementation(async () => {
        count = 0
      }),
      isSupported: vi.fn().mockResolvedValue({ isSupported: true }),
      checkPermissions: vi.fn().mockResolvedValue({ display: 'prompt' }),
      requestPermissions: vi.fn().mockResolvedValue({ display: 'granted' }),
    }

    const badge = createCapacitorBadgeProvider({ plugin })
    expect(await badge.getPermissionStatus()).toBe('prompt')
    expect(await badge.requestPermission()).toBe('granted')

    await badge.set(3)
    expect(await badge.get()).toBe(3)
    expect(await badge.increment()).toBe(4)
    expect(await badge.decrement()).toBe(3)
    expect(await badge.decrement(5)).toBe(0)
    expect(plugin.clear).toHaveBeenCalled()

    await badge.set(2)
    expect(await badge.getState()).toEqual({
      count: 2,
      supported: true,
      permissionGranted: false,
    })

    expect(await badge.getCapabilities()).toEqual({
      supported: true,
      requiresPermission: true,
      supportsText: false,
      canClear: true,
    })
  })
})
