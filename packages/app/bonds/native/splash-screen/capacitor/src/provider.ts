/**
 * Capacitor splash screen provider implementation for `@molecule/app-splash-screen`.
 *
 * @module
 */

import type {
  SplashScreenCapabilities,
  SplashScreenConfig,
  SplashScreenHideOptions,
  SplashScreenProvider,
  SplashScreenShowOptions,
  SplashScreenState,
} from '@molecule/app-splash-screen'

import type { CapacitorSplashScreenConfig, CapacitorSplashScreenPlugin } from './types.js'

const SPLASH_PACKAGE = '@capacitor/splash-screen'

/**
 * Creates a Capacitor splash screen provider implementing `@molecule/app-splash-screen`.
 *
 * @param config - Optional default fade duration or plugin override.
 * @returns A `SplashScreenProvider` backed by `@capacitor/splash-screen`.
 */
export function createCapacitorSplashScreenProvider(
  config: CapacitorSplashScreenConfig = {},
): SplashScreenProvider {
  let visible = false
  let animating = false
  let defaultFadeOutDuration = config.defaultFadeOutDuration
  let defaultFadeInDuration: number | undefined
  let defaultShowDuration: number | undefined
  let defaultAutoHide: boolean | undefined

  const loadPlugin = async (): Promise<CapacitorSplashScreenPlugin> => {
    if (config.plugin) return config.plugin
    try {
      const mod = (await import(SPLASH_PACKAGE)) as {
        SplashScreen?: CapacitorSplashScreenPlugin
      }
      if (mod.SplashScreen) return mod.SplashScreen
      throw new TypeError('Module does not export SplashScreen')
    } catch (error) {
      throw new Error(
        `\`${SPLASH_PACKAGE}\` is required but not installed. Install it with: \`npm install ${SPLASH_PACKAGE}\``,
        { cause: error },
      )
    }
  }

  return {
    async show(options?: SplashScreenShowOptions): Promise<void> {
      const plugin = await loadPlugin()
      animating = true
      try {
        await plugin.show({
          autoHide: options?.autoHide ?? defaultAutoHide,
          showDuration: options?.showDuration ?? defaultShowDuration,
          fadeInDuration: options?.fadeInDuration ?? defaultFadeInDuration,
          fadeOutDuration: options?.fadeOutDuration ?? defaultFadeOutDuration,
        })
        visible = true
      } finally {
        animating = false
      }
    },

    async hide(options?: SplashScreenHideOptions): Promise<void> {
      const plugin = await loadPlugin()
      animating = true
      try {
        const fadeOutDuration = options?.fadeOutDuration ?? defaultFadeOutDuration
        await plugin.hide(fadeOutDuration !== undefined ? { fadeOutDuration } : undefined)
        visible = false
      } finally {
        animating = false
      }
    },

    async getState(): Promise<SplashScreenState> {
      return { visible, animating }
    },

    async isVisible(): Promise<boolean> {
      return visible
    },

    async configure(splashConfig: SplashScreenConfig): Promise<void> {
      if (splashConfig.fadeOutDuration !== undefined) {
        defaultFadeOutDuration = splashConfig.fadeOutDuration
      }
      if (splashConfig.fadeInDuration !== undefined) {
        defaultFadeInDuration = splashConfig.fadeInDuration
      }
      if (splashConfig.showDuration !== undefined) {
        defaultShowDuration = splashConfig.showDuration
      }
      if (splashConfig.autoHide !== undefined) {
        defaultAutoHide = splashConfig.autoHide
      }
    },

    async getCapabilities(): Promise<SplashScreenCapabilities> {
      return {
        supported: true,
        spinnerSupported: true,
        configurable: true,
        dynamicBackground: false,
      }
    },
  }
}

/** Default Capacitor splash screen provider. */
export const provider: SplashScreenProvider = createCapacitorSplashScreenProvider()
