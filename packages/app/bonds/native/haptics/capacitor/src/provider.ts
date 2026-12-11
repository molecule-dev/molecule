/**
 * Capacitor haptics provider implementation for `@molecule/app-haptics`.
 *
 * @module
 */

import type {
  HapticCapabilities,
  HapticPatternElement,
  HapticsProvider,
  ImpactStyle,
  NotificationType,
} from '@molecule/app-haptics'

import type { CapacitorHapticsConfig, CapacitorHapticsPlugin } from './types.js'

const HAPTICS_PACKAGE = '@capacitor/haptics'

/**
 * Maps Molecule `ImpactStyle` to Capacitor `ImpactStyle` enum string.
 *
 * @param style - Molecule impact style.
 * @returns Capacitor impact style (`'LIGHT'`, `'MEDIUM'`, or `'HEAVY'`).
 */
function toCapacitorImpact(style: ImpactStyle): 'HEAVY' | 'MEDIUM' | 'LIGHT' {
  switch (style) {
    case 'light':
    case 'soft':
      return 'LIGHT'
    case 'heavy':
    case 'rigid':
      return 'HEAVY'
    default:
      return 'MEDIUM'
  }
}

/**
 * Maps Molecule `NotificationType` to Capacitor `NotificationType` enum string.
 *
 * @param type - Molecule notification haptic type.
 * @returns Capacitor notification type (`'SUCCESS'`, `'WARNING'`, or `'ERROR'`).
 */
function toCapacitorNotification(type: NotificationType): 'SUCCESS' | 'WARNING' | 'ERROR' {
  switch (type) {
    case 'warning':
      return 'WARNING'
    case 'error':
      return 'ERROR'
    default:
      return 'SUCCESS'
  }
}

/**
 * Sleeps for the specified number of milliseconds (used between custom pattern elements).
 *
 * @param ms - Pause duration in milliseconds.
 * @returns Promise resolving after `ms` milliseconds.
 */
const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, Math.max(0, ms))
  })

/**
 * Creates a Capacitor haptics provider implementing `@molecule/app-haptics`.
 *
 * Falls back gracefully to `navigator.vibrate` (or silent no-op) on browsers without
 * `@capacitor/haptics`.
 *
 * @param config - Optional plugin override.
 * @returns A `HapticsProvider` backed by `@capacitor/haptics`.
 */
export function createCapacitorHapticsProvider(
  config: CapacitorHapticsConfig = {},
): HapticsProvider {
  const loadOptionalPlugin = async (): Promise<CapacitorHapticsPlugin | undefined> => {
    if (config.plugin) return config.plugin
    try {
      const mod = (await import(HAPTICS_PACKAGE)) as { Haptics?: CapacitorHapticsPlugin }
      return mod.Haptics
    } catch (_error) {
      // @capacitor/haptics is an optional peer; fall back to navigator.vibrate on web.
      return undefined
    }
  }

  const provider: HapticsProvider = {
    async impact(style: ImpactStyle = 'medium'): Promise<void> {
      const plugin = await loadOptionalPlugin()
      if (plugin) {
        await plugin.impact({ style: toCapacitorImpact(style) })
        return
      }
      const duration =
        style === 'heavy' || style === 'rigid'
          ? 35
          : style === 'light' || style === 'soft'
            ? 10
            : 20
      globalThis.navigator?.vibrate?.(duration)
    },

    async notification(type: NotificationType = 'success'): Promise<void> {
      const plugin = await loadOptionalPlugin()
      if (plugin) {
        await plugin.notification({ type: toCapacitorNotification(type) })
        return
      }
      globalThis.navigator?.vibrate?.(type === 'error' ? [40, 30, 40] : 25)
    },

    async selection(): Promise<void> {
      const plugin = await loadOptionalPlugin()
      if (plugin) {
        await plugin.selectionStart()
        await plugin.selectionChanged()
        await plugin.selectionEnd()
        return
      }
      globalThis.navigator?.vibrate?.(8)
    },

    async vibrate(duration = 300): Promise<void> {
      const plugin = await loadOptionalPlugin()
      if (plugin) {
        await plugin.vibrate({ duration })
        return
      }
      globalThis.navigator?.vibrate?.(duration)
    },

    async playPattern(pattern: HapticPatternElement[]): Promise<void> {
      for (const step of pattern) {
        if (step.type === 'pause') {
          await sleep(step.duration ?? 50)
        } else {
          await provider.impact(step.style ?? 'medium')
        }
      }
    },

    async isSupported(): Promise<boolean> {
      const plugin = await loadOptionalPlugin()
      if (plugin) return true
      return typeof globalThis.navigator?.vibrate === 'function'
    },

    async getCapabilities(): Promise<HapticCapabilities> {
      const plugin = await loadOptionalPlugin()
      if (plugin) {
        return {
          supported: true,
          impactFeedback: true,
          notificationFeedback: true,
          selectionFeedback: true,
          customPatterns: true,
        }
      }
      const webVibrate = typeof globalThis.navigator?.vibrate === 'function'
      return {
        supported: webVibrate,
        impactFeedback: webVibrate,
        notificationFeedback: webVibrate,
        selectionFeedback: webVibrate,
        customPatterns: webVibrate,
      }
    },
  }

  return provider
}

/** Default Capacitor haptics provider. */
export const provider: HapticsProvider = createCapacitorHapticsProvider()
