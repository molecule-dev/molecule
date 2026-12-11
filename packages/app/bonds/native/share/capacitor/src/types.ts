/**
 * Type definitions for the Capacitor share provider.
 *
 * @module
 */

/** Minimal structural contract for `@capacitor/share`. */
export interface CapacitorSharePlugin {
  canShare(): Promise<{ value: boolean }>
  share(options: {
    title?: string
    text?: string
    url?: string
    files?: string[]
    dialogTitle?: string
  }): Promise<{ activityType?: string }>
}

/**
 * Configuration options for `createCapacitorShareProvider()`.
 */
export interface CapacitorShareConfig {
  /** Optional injected `@capacitor/share` plugin (for tests or custom wrappers). */
  plugin?: CapacitorSharePlugin
}
