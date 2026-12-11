/**
 * Type definitions for the Capacitor badge provider.
 *
 * @module
 */

/** Minimal structural contract for `@capawesome/capacitor-badge`. */
export interface CapacitorBadgePlugin {
  get(): Promise<{ count: number }>
  set(options: { count: number }): Promise<void>
  increase(): Promise<void>
  decrease(): Promise<void>
  clear(): Promise<void>
  isSupported(): Promise<{ isSupported: boolean }>
  checkPermissions(): Promise<{ display: string }>
  requestPermissions(): Promise<{ display: string }>
}

/**
 * Configuration options for `createCapacitorBadgeProvider()`.
 */
export interface CapacitorBadgeConfig {
  /** Optional injected `@capawesome/capacitor-badge` plugin (for tests or custom wrappers). */
  plugin?: CapacitorBadgePlugin
}
