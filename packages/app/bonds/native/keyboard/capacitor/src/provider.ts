/**
 * Capacitor virtual keyboard provider implementation for `@molecule/app-keyboard`.
 *
 * @module
 */

import { t } from '@molecule/app-i18n'
import type {
  AccessoryBarOptions,
  KeyboardCapabilities,
  KeyboardHideEvent,
  KeyboardProvider,
  KeyboardResizeMode,
  KeyboardScrollOptions,
  KeyboardShowEvent,
  KeyboardState,
  KeyboardStyle,
} from '@molecule/app-keyboard'

import type {
  CapacitorKeyboardConfig,
  CapacitorKeyboardPlugin,
  CapacitorListenerHandle,
} from './types.js'

const KEYBOARD_PACKAGE = '@capacitor/keyboard'
const CORE_PACKAGE = '@capacitor/core'

/**
 * Maps Molecule `KeyboardStyle` to Capacitor `KeyboardStyle` enum strings.
 *
 * @param style - Molecule keyboard style.
 * @returns Capacitor style string (`'DARK'`, `'LIGHT'`, or `'DEFAULT'`).
 */
function toCapacitorKeyboardStyle(style: KeyboardStyle): 'DARK' | 'LIGHT' | 'DEFAULT' {
  switch (style) {
    case 'dark':
      return 'DARK'
    case 'light':
      return 'LIGHT'
    default:
      return 'DEFAULT'
  }
}

/**
 * Detects the active Capacitor runtime platform (`'ios'`, `'android'`, or `'web'`).
 *
 * @param override - Optional explicit platform override.
 * @returns Platform string.
 */
async function detectPlatform(
  override?: 'ios' | 'android' | 'web',
): Promise<'ios' | 'android' | 'web'> {
  if (override) return override
  const winCap = (globalThis as { Capacitor?: { getPlatform?: () => string } }).Capacitor
  if (typeof winCap?.getPlatform === 'function') {
    const p = winCap.getPlatform()
    if (p === 'ios' || p === 'android' || p === 'web') return p
  }
  try {
    const mod = (await import(CORE_PACKAGE)) as { Capacitor?: { getPlatform?: () => string } }
    const p = mod.Capacitor?.getPlatform?.()
    if (p === 'ios' || p === 'android' || p === 'web') return p
  } catch (_error) {
    // @capacitor/core is optional; fall back to web when not running inside Capacitor.
  }
  return 'web'
}

/**
 * Creates a Capacitor keyboard provider implementing `@molecule/app-keyboard`.
 *
 * @param config - Optional platform or plugin overrides.
 * @returns A `KeyboardProvider` backed by `@capacitor/keyboard`.
 */
export function createCapacitorKeyboardProvider(
  config: CapacitorKeyboardConfig = {},
): KeyboardProvider {
  let visible = false
  let height = 0

  const loadPlugin = async (): Promise<CapacitorKeyboardPlugin> => {
    if (config.plugin) return config.plugin
    try {
      const mod = (await import(KEYBOARD_PACKAGE)) as { Keyboard?: CapacitorKeyboardPlugin }
      if (mod.Keyboard) return mod.Keyboard
      throw new TypeError('Module does not export Keyboard')
    } catch (error) {
      throw new Error(
        t(
          'keyboard.error.missingDependency',
          { library: KEYBOARD_PACKAGE },
          { defaultValue: '`{{library}}` is required but not installed.' },
        ),
        { cause: error },
      )
    }
  }

  const attachListener = (attach: () => Promise<CapacitorListenerHandle>): (() => void) => {
    let disposed = false
    let activeHandle: CapacitorListenerHandle | undefined

    void attach()
      .then((handle) => {
        if (disposed) {
          void handle.remove().catch((_err) => {
            // Best-effort cleanup when unsubscribed before async attachment resolved.
          })
          return
        }
        activeHandle = handle
      })
      .catch((_error) => {
        // Optional native plugin unavailable (e.g. web preview) — no native events will fire.
      })

    return () => {
      disposed = true
      if (activeHandle) {
        void activeHandle.remove().catch((_err) => {
          // Best-effort cleanup on unsubscribe.
        })
        activeHandle = undefined
      }
    }
  }

  const provider: KeyboardProvider = {
    async show(): Promise<void> {
      const plugin = await loadPlugin()
      await plugin.show()
      visible = true
    },

    async hide(): Promise<void> {
      const plugin = await loadPlugin()
      await plugin.hide()
      visible = false
      height = 0
    },

    async toggle(): Promise<void> {
      if (visible) {
        await provider.hide()
      } else {
        await provider.show()
      }
    },

    async getState(): Promise<KeyboardState> {
      const screenHeight =
        typeof globalThis.window !== 'undefined' ? globalThis.window.innerHeight : 0
      return { isVisible: visible, height, screenHeight }
    },

    async isVisible(): Promise<boolean> {
      return visible
    },

    async setResizeMode(mode: KeyboardResizeMode): Promise<void> {
      const plugin = await loadPlugin()
      await plugin.setResizeMode({ mode })
    },

    async setStyle(style: KeyboardStyle): Promise<void> {
      const plugin = await loadPlugin()
      await plugin.setStyle({ style: toCapacitorKeyboardStyle(style) })
    },

    async setAccessoryBar(options: AccessoryBarOptions): Promise<void> {
      const plugin = await loadPlugin()
      await plugin.setAccessoryBarVisible({ isVisible: options.visible })
    },

    async setScroll(options: KeyboardScrollOptions): Promise<void> {
      const plugin = await loadPlugin()
      await plugin.setScroll({ isDisabled: !options.enabled })
    },

    onShow(callback: (event: KeyboardShowEvent) => void): () => void {
      return attachListener(async () => {
        const plugin = await loadPlugin()
        return plugin.addListener('keyboardWillShow', (info) => {
          visible = true
          height = info.keyboardHeight
          callback({ keyboardHeight: info.keyboardHeight })
        })
      })
    },

    onHide(callback: (event: KeyboardHideEvent) => void): () => void {
      return attachListener(async () => {
        const plugin = await loadPlugin()
        return plugin.addListener('keyboardWillHide', () => {
          visible = false
          height = 0
          callback({})
        })
      })
    },

    onHeightChange(callback: (nextHeight: number) => void): () => void {
      const unsubShow = provider.onShow((event) => callback(event.keyboardHeight))
      const unsubHide = provider.onHide(() => callback(0))
      return () => {
        unsubShow()
        unsubHide()
      }
    },

    async getCapabilities(): Promise<KeyboardCapabilities> {
      const platform = await detectPlatform(config.platform)
      const isNative = platform === 'ios' || platform === 'android'
      return {
        supported: isNative,
        canShowHide: isNative,
        canSetResizeMode: platform === 'ios',
        canSetStyle: platform === 'ios',
        canControlAccessoryBar: platform === 'ios',
        canControlScroll: platform === 'ios',
      }
    },
  }

  return provider
}

/** Default Capacitor keyboard provider. */
export const provider: KeyboardProvider = createCapacitorKeyboardProvider()
