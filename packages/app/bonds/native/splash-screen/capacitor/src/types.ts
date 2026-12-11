/**
 * Type definitions for the Capacitor splash screen provider.
 *
 * @module
 */

/** Minimal structural contract for `@capacitor/splash-screen`. */
export interface CapacitorSplashScreenPlugin {
  show(options?: {
    autoHide?: boolean
    fadeInDuration?: number
    fadeOutDuration?: number
    showDuration?: number
  }): Promise<void>
  hide(options?: { fadeOutDuration?: number }): Promise<void>
}

/**
 * Configuration options for `createCapacitorSplashScreenProvider()`.
 */
export interface CapacitorSplashScreenConfig {
  /** Default fade-out duration in milliseconds when `hide()` is called without options. */
  defaultFadeOutDuration?: number
  /** Optional injected `@capacitor/splash-screen` plugin (for tests or custom wrappers). */
  plugin?: CapacitorSplashScreenPlugin
}
