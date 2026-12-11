/**
 * Capacitor app icon badge provider implementation for `@molecule/app-badge`.
 *
 * Uses `@capawesome/capacitor-badge` on iOS/Android with transparent Web Badging
 * API (`navigator.setAppBadge` / `navigator.clearAppBadge`) fallback on browsers.
 *
 * @module
 */

import type {
  BadgeCapabilities,
  BadgePermissionStatus,
  BadgeProvider,
  BadgeState,
} from '@molecule/app-badge'

import type { CapacitorBadgeConfig, CapacitorBadgePlugin } from './types.js'

const BADGE_PACKAGE = '@capawesome/capacitor-badge'

/**
 * Maps a Capacitor permission string to Molecule's `BadgePermissionStatus`.
 *
 * @param status - Raw permission value (`granted`, `denied`, `prompt`, `prompt-with-rationale`).
 * @returns Normalized `BadgePermissionStatus`.
 */
function mapPermission(status: string): BadgePermissionStatus {
  switch (status) {
    case 'granted':
      return 'granted'
    case 'denied':
      return 'denied'
    case 'prompt':
    case 'prompt-with-rationale':
      return 'prompt'
    default:
      return 'unsupported'
  }
}

/**
 * Creates a Capacitor badge provider implementing `@molecule/app-badge`.
 *
 * @param config - Optional plugin override.
 * @returns A `BadgeProvider` backed by `@capawesome/capacitor-badge` with Web Badging fallback.
 */
export function createCapacitorBadgeProvider(config: CapacitorBadgeConfig = {}): BadgeProvider {
  let cachedCount = 0

  const loadOptionalPlugin = async (): Promise<CapacitorBadgePlugin | undefined> => {
    if (config.plugin) return config.plugin
    try {
      const mod = (await import(BADGE_PACKAGE)) as { Badge?: CapacitorBadgePlugin }
      return mod.Badge
    } catch (_error) {
      // @capawesome/capacitor-badge is an optional peer; fall back to Web Badging API on web.
      return undefined
    }
  }

  const getWebBadger = ():
    | { setAppBadge?: (count?: number) => Promise<void>; clearAppBadge?: () => Promise<void> }
    | undefined =>
    globalThis.navigator as
      | { setAppBadge?: (count?: number) => Promise<void>; clearAppBadge?: () => Promise<void> }
      | undefined

  const provider: BadgeProvider = {
    async set(count: number): Promise<void> {
      const normalized = Math.max(0, Math.floor(count))
      cachedCount = normalized
      const plugin = await loadOptionalPlugin()
      if (plugin) {
        if (normalized === 0) {
          await plugin.clear()
        } else {
          await plugin.set({ count: normalized })
        }
        return
      }
      const nav = getWebBadger()
      if (normalized === 0 && typeof nav?.clearAppBadge === 'function') {
        await nav.clearAppBadge()
      } else if (typeof nav?.setAppBadge === 'function') {
        await nav.setAppBadge(normalized)
      }
    },

    async get(): Promise<number> {
      const plugin = await loadOptionalPlugin()
      if (plugin) {
        const { count } = await plugin.get()
        cachedCount = count
        return count
      }
      return cachedCount
    },

    async clear(): Promise<void> {
      cachedCount = 0
      const plugin = await loadOptionalPlugin()
      if (plugin) {
        await plugin.clear()
        return
      }
      const nav = getWebBadger()
      if (typeof nav?.clearAppBadge === 'function') {
        await nav.clearAppBadge()
      }
    },

    async increment(amount = 1): Promise<number> {
      const plugin = await loadOptionalPlugin()
      if (plugin && amount === 1) {
        await plugin.increase()
        const { count } = await plugin.get()
        cachedCount = count
        return count
      }
      const current = await provider.get()
      const next = Math.max(0, current + Math.floor(amount))
      await provider.set(next)
      return next
    },

    async decrement(amount = 1): Promise<number> {
      const plugin = await loadOptionalPlugin()
      if (plugin && amount === 1) {
        const current = await provider.get()
        if (current <= 1) {
          await plugin.clear()
          cachedCount = 0
          return 0
        }
        await plugin.decrease()
        const { count } = await plugin.get()
        cachedCount = count
        return count
      }
      const current = await provider.get()
      const next = Math.max(0, current - Math.floor(amount))
      await provider.set(next)
      return next
    },

    async isSupported(): Promise<boolean> {
      const plugin = await loadOptionalPlugin()
      if (plugin) {
        const { isSupported } = await plugin.isSupported()
        return isSupported
      }
      return typeof getWebBadger()?.setAppBadge === 'function'
    },

    async getPermissionStatus(): Promise<BadgePermissionStatus> {
      const plugin = await loadOptionalPlugin()
      if (plugin) {
        const { display } = await plugin.checkPermissions()
        return mapPermission(display)
      }
      return (await provider.isSupported()) ? 'granted' : 'unsupported'
    },

    async requestPermission(): Promise<BadgePermissionStatus> {
      const plugin = await loadOptionalPlugin()
      if (plugin) {
        const { display } = await plugin.requestPermissions()
        return mapPermission(display)
      }
      return (await provider.isSupported()) ? 'granted' : 'unsupported'
    },

    async getState(): Promise<BadgeState> {
      const [count, supported, permission] = await Promise.all([
        provider.get(),
        provider.isSupported(),
        provider.getPermissionStatus(),
      ])
      return {
        count,
        supported,
        permissionGranted: permission === 'granted',
      }
    },

    async getCapabilities(): Promise<BadgeCapabilities> {
      const plugin = await loadOptionalPlugin()
      const supported = await provider.isSupported()
      return {
        supported,
        requiresPermission: Boolean(plugin),
        supportsText: false,
        canClear: supported,
      }
    },
  }

  return provider
}

/** Default Capacitor badge provider. */
export const provider: BadgeProvider = createCapacitorBadgeProvider()
