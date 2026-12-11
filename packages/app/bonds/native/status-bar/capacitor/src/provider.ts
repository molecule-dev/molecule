/**
 * Capacitor status bar provider implementation for `@molecule/app-status-bar`.
 *
 * Maps Molecule's content-oriented `StatusBarStyle` (`'dark'` = dark icons/text,
 * `'light'` = light icons/text) to `@capacitor/status-bar`'s background-oriented
 * `Style` enum (`'LIGHT'` = dark text for light backgrounds, `'DARK'` = light
 * text for dark backgrounds) so theme contrast is always accurate.
 *
 * @module
 */

import { t } from '@molecule/app-i18n'
import type {
  StatusBarAnimation,
  StatusBarCapabilities,
  StatusBarConfig,
  StatusBarProvider,
  StatusBarState,
  StatusBarStyle,
} from '@molecule/app-status-bar'

import type { CapacitorStatusBarConfig, CapacitorStatusBarPlugin } from './types.js'

const STATUS_BAR_PACKAGE = '@capacitor/status-bar'
const CORE_PACKAGE = '@capacitor/core'

/**
 * Maps Molecule's icon/content style to Capacitor's background-oriented Style enum.
 *
 * @param style - Molecule content style (`'dark'` icons vs `'light'` icons).
 * @returns Capacitor Style value (`'LIGHT'`, `'DARK'`, or `'DEFAULT'`).
 */
function toCapacitorStyle(style: StatusBarStyle): 'DARK' | 'LIGHT' | 'DEFAULT' {
  switch (style) {
    case 'dark':
      // Dark icons/text sit on a light status bar background (Capacitor Style.Light).
      return 'LIGHT'
    case 'light':
      // Light icons/text sit on a dark status bar background (Capacitor Style.Dark).
      return 'DARK'
    default:
      return 'DEFAULT'
  }
}

/**
 * Maps Capacitor's background-oriented Style string back to Molecule's content style.
 *
 * @param style - Raw Capacitor style string.
 * @returns Molecule `StatusBarStyle`.
 */
function fromCapacitorStyle(style: string): StatusBarStyle {
  switch (style.toUpperCase()) {
    case 'LIGHT':
      return 'dark'
    case 'DARK':
      return 'light'
    default:
      return 'default'
  }
}

/**
 * Maps Molecule's animation name to Capacitor's `Animation` enum string.
 *
 * @param animation - Optional Molecule status bar animation.
 * @returns Capacitor animation string.
 */
function toCapacitorAnimation(animation?: StatusBarAnimation): 'NONE' | 'SLIDE' | 'FADE' {
  switch (animation) {
    case 'fade':
      return 'FADE'
    case 'slide':
      return 'SLIDE'
    default:
      return 'NONE'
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
    // @capacitor/core is optional; default to web when not running inside Capacitor.
  }
  return 'web'
}

/**
 * Creates a Capacitor status bar provider implementing `@molecule/app-status-bar`.
 *
 * @param config - Optional initial style/color, platform, or plugin override.
 * @returns A `StatusBarProvider` backed by `@capacitor/status-bar`.
 */
export function createCapacitorStatusBarProvider(
  config: CapacitorStatusBarConfig = {},
): StatusBarProvider {
  let currentStyle: StatusBarStyle = config.initialStyle ?? 'default'
  let currentBackgroundColor = config.initialBackgroundColor ?? '#000000'
  let currentVisible = true
  let currentOverlaysWebView = false

  const loadPlugin = async (): Promise<CapacitorStatusBarPlugin> => {
    if (config.plugin) return config.plugin
    try {
      const mod = (await import(STATUS_BAR_PACKAGE)) as { StatusBar?: CapacitorStatusBarPlugin }
      if (mod.StatusBar) return mod.StatusBar
      throw new TypeError('Module does not export StatusBar')
    } catch (error) {
      throw new Error(
        t(
          'statusBar.error.missingDependency',
          { library: STATUS_BAR_PACKAGE },
          { defaultValue: '`{{library}}` is required but not installed.' },
        ),
        { cause: error },
      )
    }
  }

  const provider: StatusBarProvider = {
    async setBackgroundColor(color: string): Promise<void> {
      const plugin = await loadPlugin()
      await plugin.setBackgroundColor({ color })
      currentBackgroundColor = color
    },

    async setStyle(style: StatusBarStyle): Promise<void> {
      const plugin = await loadPlugin()
      await plugin.setStyle({ style: toCapacitorStyle(style) })
      currentStyle = style
    },

    async show(animation?: StatusBarAnimation): Promise<void> {
      const plugin = await loadPlugin()
      await plugin.show({ animation: toCapacitorAnimation(animation) })
      currentVisible = true
    },

    async hide(animation?: StatusBarAnimation): Promise<void> {
      const plugin = await loadPlugin()
      await plugin.hide({ animation: toCapacitorAnimation(animation) })
      currentVisible = false
    },

    async setOverlaysWebView(overlay: boolean): Promise<void> {
      const plugin = await loadPlugin()
      await plugin.setOverlaysWebView({ overlay })
      currentOverlaysWebView = overlay
    },

    async getState(): Promise<StatusBarState> {
      const plugin = await loadPlugin()
      const info = await plugin.getInfo()
      currentVisible = info.visible
      currentStyle = fromCapacitorStyle(info.style)
      if (info.color) currentBackgroundColor = info.color
      if (typeof info.overlays === 'boolean') currentOverlaysWebView = info.overlays
      return {
        visible: currentVisible,
        backgroundColor: currentBackgroundColor,
        style: currentStyle,
        overlaysWebView: currentOverlaysWebView,
        height: 0,
      }
    },

    async getHeight(): Promise<number> {
      return 0
    },

    async configure(statusBarConfig: StatusBarConfig): Promise<void> {
      if (statusBarConfig.backgroundColor !== undefined) {
        await provider.setBackgroundColor(statusBarConfig.backgroundColor)
      }
      if (statusBarConfig.style !== undefined) {
        await provider.setStyle(statusBarConfig.style)
      }
      if (statusBarConfig.visible !== undefined) {
        if (statusBarConfig.visible) {
          await provider.show()
        } else {
          await provider.hide()
        }
      }
      if (statusBarConfig.overlaysWebView !== undefined) {
        await provider.setOverlaysWebView(statusBarConfig.overlaysWebView)
      }
    },

    async getCapabilities(): Promise<StatusBarCapabilities> {
      const platform = await detectPlatform(config.platform)
      const isNative = platform === 'ios' || platform === 'android'
      return {
        supported: isNative,
        canSetBackgroundColor: platform === 'android',
        canSetStyle: isNative,
        canSetVisibility: isNative,
        canSetOverlay: isNative,
        supportsAnimation: platform === 'ios',
      }
    },
  }

  return provider
}

/** Default Capacitor status bar provider. */
export const provider: StatusBarProvider = createCapacitorStatusBarProvider()
