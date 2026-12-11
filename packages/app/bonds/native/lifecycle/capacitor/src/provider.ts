/**
 * Capacitor lifecycle provider implementation for `@molecule/app-lifecycle`.
 *
 * Bridges `@capacitor/app` (foreground/background state + deep link URLs) and
 * `@capacitor/network` into Molecule's `LifecycleProvider` interface so
 * `@molecule/app-platform`'s `createCapacitorApp()` receives real native
 * lifecycle and Universal Links / App Links events.
 *
 * @module
 */

import type {
  AppState,
  AppStateListener,
  BatteryState,
  BatteryStateListener,
  LaunchInfo,
  LifecycleProvider,
  NavigatorWithBattery,
  NetworkState,
  NetworkStateListener,
} from '@molecule/app-lifecycle'
import { getLogger } from '@molecule/app-logger'

import type {
  CapacitorAppPlugin,
  CapacitorLifecycleConfig,
  CapacitorListenerHandle,
  CapacitorNetworkPlugin,
} from './types.js'

const APP_PACKAGE = '@capacitor/app'
const NETWORK_PACKAGE = '@capacitor/network'

/**
 * Normalizes a Capacitor `Network.connectionType` string to Molecule's `NetworkState`.
 *
 * @param status - Raw Capacitor network status.
 * @returns Normalized `NetworkState`.
 */
function mapNetworkState(status: { connected: boolean; connectionType: string }): NetworkState {
  const raw = status.connectionType.toLowerCase()
  const connectionType: NetworkState['connectionType'] =
    raw === 'wifi' || raw === 'cellular' || raw === 'ethernet' || raw === 'none' ? raw : 'unknown'
  return {
    connected: status.connected,
    connectionType,
    isExpensive: connectionType === 'cellular',
  }
}

/**
 * Creates a Capacitor lifecycle provider implementing `@molecule/app-lifecycle`.
 *
 * @param config - Optional injected `@capacitor/app` and `@capacitor/network` plugins.
 * @returns A `LifecycleProvider` backed by Capacitor plugins with web fallbacks.
 */
export function createCapacitorLifecycleProvider(
  config: CapacitorLifecycleConfig = {},
): LifecycleProvider {
  const logger = getLogger('lifecycle')
  const handles: CapacitorListenerHandle[] = []
  const domCleanups: Array<() => void> = []

  let currentAppState: AppState =
    typeof globalThis.document !== 'undefined' && globalThis.document.visibilityState === 'hidden'
      ? 'background'
      : 'active'

  const loadAppPlugin = async (): Promise<CapacitorAppPlugin | undefined> => {
    if (config.app) return config.app
    try {
      const mod = (await import(APP_PACKAGE)) as { App?: CapacitorAppPlugin }
      return mod.App
    } catch (_error) {
      // @capacitor/app is an optional peer; web fallbacks remain active when absent.
      return undefined
    }
  }

  const loadNetworkPlugin = async (): Promise<CapacitorNetworkPlugin | undefined> => {
    if (config.network) return config.network
    try {
      const mod = (await import(NETWORK_PACKAGE)) as { Network?: CapacitorNetworkPlugin }
      return mod.Network
    } catch (_error) {
      // @capacitor/network is an optional peer; navigator.onLine fallback is used when absent.
      return undefined
    }
  }

  const attachManagedHandle = (
    attach: () => Promise<CapacitorListenerHandle | undefined>,
  ): (() => void) => {
    let disposed = false
    let activeHandle: CapacitorListenerHandle | undefined

    void attach()
      .then((handle) => {
        if (!handle) return
        if (disposed) {
          void handle.remove().catch((_err) => {
            // Best-effort cleanup when unsubscribed before listener attached.
          })
          return
        }
        activeHandle = handle
        handles.push(handle)
      })
      .catch((error) => {
        logger.warn('Failed to attach Capacitor lifecycle listener', error)
      })

    return () => {
      disposed = true
      if (activeHandle) {
        const idx = handles.indexOf(activeHandle)
        if (idx >= 0) handles.splice(idx, 1)
        void activeHandle.remove().catch((_err) => {
          // Best-effort cleanup on unsubscribe.
        })
        activeHandle = undefined
      }
    }
  }

  const provider: LifecycleProvider = {
    getAppState(): AppState {
      return currentAppState
    },

    async getNetworkState(): Promise<NetworkState> {
      const network = await loadNetworkPlugin()
      if (network) {
        const status = await network.getStatus()
        return mapNetworkState(status)
      }
      const connected =
        typeof globalThis.navigator !== 'undefined' ? globalThis.navigator.onLine !== false : true
      return {
        connected,
        connectionType: connected ? 'unknown' : 'none',
      }
    },

    async getBatteryState(): Promise<BatteryState | null> {
      const nav = globalThis.navigator as NavigatorWithBattery | undefined
      if (typeof nav?.getBattery !== 'function') return null
      try {
        const battery = await nav.getBattery()
        return {
          level: battery.level,
          charging: battery.charging,
          chargingTime: Number.isFinite(battery.chargingTime) ? battery.chargingTime : undefined,
          dischargingTime: Number.isFinite(battery.dischargingTime)
            ? battery.dischargingTime
            : undefined,
        }
      } catch (_error) {
        // Battery API may be blocked by WebView permissions policy.
        return null
      }
    },

    async getLaunchInfo(): Promise<LaunchInfo | null> {
      const app = await loadAppPlugin()
      if (app) {
        const launch = await app.getLaunchUrl()
        return {
          coldStart: true,
          url: launch?.url,
        }
      }
      if (typeof globalThis.location !== 'undefined' && globalThis.location.href) {
        return { coldStart: true, url: globalThis.location.href }
      }
      return null
    },

    onAppStateChange(listener: AppStateListener): () => void {
      return attachManagedHandle(async () => {
        const app = await loadAppPlugin()
        if (!app) return undefined
        return app.addListener('appStateChange', ({ isActive }) => {
          const previous = currentAppState
          const current: AppState = isActive ? 'active' : 'background'
          currentAppState = current
          if (previous !== current) {
            listener({ current, previous, timestamp: Date.now() })
          }
        })
      })
    },

    onNetworkChange(listener: NetworkStateListener): () => void {
      return attachManagedHandle(async () => {
        const network = await loadNetworkPlugin()
        if (!network) return undefined
        return network.addListener('networkStatusChange', (status) => {
          listener(mapNetworkState(status))
        })
      })
    },

    onBatteryChange(listener: BatteryStateListener): () => void {
      const nav = globalThis.navigator as NavigatorWithBattery | undefined
      if (typeof nav?.getBattery !== 'function') {
        return () => {}
      }
      let disposed = false
      let cleanup: (() => void) | undefined

      void nav
        .getBattery()
        .then((battery) => {
          if (disposed) return
          const emit = (): void => {
            listener({
              level: battery.level,
              charging: battery.charging,
              chargingTime: Number.isFinite(battery.chargingTime)
                ? battery.chargingTime
                : undefined,
              dischargingTime: Number.isFinite(battery.dischargingTime)
                ? battery.dischargingTime
                : undefined,
            })
          }
          battery.addEventListener('levelchange', emit)
          battery.addEventListener('chargingchange', emit)
          cleanup = () => {
            battery.removeEventListener('levelchange', emit)
            battery.removeEventListener('chargingchange', emit)
          }
          domCleanups.push(cleanup)
        })
        .catch((_error) => {
          // Battery API unavailable in this environment.
        })

      return () => {
        disposed = true
        cleanup?.()
      }
    },

    onTerminate(listener: () => void): () => void {
      if (typeof globalThis.window === 'undefined') {
        return () => {}
      }
      const handler = (): void => {
        listener()
      }
      globalThis.window.addEventListener('pagehide', handler)
      const cleanup = (): void => {
        globalThis.window.removeEventListener('pagehide', handler)
      }
      domCleanups.push(cleanup)
      return cleanup
    },

    onUrlOpen(listener: (url: string) => void): () => void {
      return attachManagedHandle(async () => {
        const app = await loadAppPlugin()
        if (!app) return undefined
        return app.addListener('appUrlOpen', ({ url }) => {
          listener(url)
        })
      })
    },

    onMemoryWarning(_listener: () => void): () => void {
      // Capacitor @capacitor/app does not expose a native memory-warning event;
      // keep a clean no-op unsubscribe so cross-platform callers stay safe.
      return () => {}
    },

    destroy(): void {
      for (const handle of handles) {
        void handle.remove().catch((_err) => {
          // Best-effort native listener cleanup on destroy.
        })
      }
      handles.length = 0
      for (const cleanup of domCleanups) {
        cleanup()
      }
      domCleanups.length = 0
    },
  }

  return provider
}

/** Default Capacitor lifecycle provider. */
export const provider: LifecycleProvider = createCapacitorLifecycleProvider()
