/**
 * Type definitions for the Capacitor lifecycle provider.
 *
 * @module
 */

/** Minimal listener handle returned by Capacitor plugins. */
export interface CapacitorListenerHandle {
  /** Removes this native event listener. */
  remove(): Promise<void>
}

/** Minimal structural contract for `@capacitor/app`. */
export interface CapacitorAppPlugin {
  getState?(): Promise<{ isActive: boolean }>
  getLaunchUrl(): Promise<{ url?: string } | undefined>
  addListener(
    eventName: 'appStateChange',
    listenerFunc: (state: { isActive: boolean }) => void,
  ): Promise<CapacitorListenerHandle>
  addListener(
    eventName: 'appUrlOpen',
    listenerFunc: (event: { url: string }) => void,
  ): Promise<CapacitorListenerHandle>
  addListener(eventName: 'pause', listenerFunc: () => void): Promise<CapacitorListenerHandle>
  addListener(eventName: 'resume', listenerFunc: () => void): Promise<CapacitorListenerHandle>
}

/** Minimal structural contract for `@capacitor/network`. */
export interface CapacitorNetworkPlugin {
  getStatus(): Promise<{ connected: boolean; connectionType: string }>
  addListener(
    eventName: 'networkStatusChange',
    listenerFunc: (status: { connected: boolean; connectionType: string }) => void,
  ): Promise<CapacitorListenerHandle>
}

/**
 * Configuration options for `createCapacitorLifecycleProvider()`.
 */
export interface CapacitorLifecycleConfig {
  /** Optional injected `@capacitor/app` plugin (for tests or custom wrappers). */
  app?: CapacitorAppPlugin
  /** Optional injected `@capacitor/network` plugin. */
  network?: CapacitorNetworkPlugin
}
