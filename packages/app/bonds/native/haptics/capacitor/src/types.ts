/**
 * Type definitions for the Capacitor haptics provider.
 *
 * @module
 */

/** Minimal structural contract for `@capacitor/haptics`. */
export interface CapacitorHapticsPlugin {
  impact(options?: { style?: 'HEAVY' | 'MEDIUM' | 'LIGHT' }): Promise<void>
  notification(options?: { type?: 'SUCCESS' | 'WARNING' | 'ERROR' }): Promise<void>
  vibrate(options?: { duration?: number }): Promise<void>
  selectionStart(): Promise<void>
  selectionChanged(): Promise<void>
  selectionEnd(): Promise<void>
}

/**
 * Configuration options for `createCapacitorHapticsProvider()`.
 */
export interface CapacitorHapticsConfig {
  /** Optional injected `@capacitor/haptics` plugin (for tests or custom wrappers). */
  plugin?: CapacitorHapticsPlugin
}
