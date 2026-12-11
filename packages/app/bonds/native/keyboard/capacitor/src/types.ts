/**
 * Type definitions for the Capacitor keyboard provider.
 *
 * @module
 */

/** Minimal listener handle returned by Capacitor plugins. */
export interface CapacitorListenerHandle {
  /** Removes this native event listener. */
  remove(): Promise<void>
}

/** Minimal structural contract for `@capacitor/keyboard`. */
export interface CapacitorKeyboardPlugin {
  show(): Promise<void>
  hide(): Promise<void>
  setAccessoryBarVisible(options: { isVisible: boolean }): Promise<void>
  setScroll(options: { isDisabled: boolean }): Promise<void>
  setStyle(options: { style: 'DARK' | 'LIGHT' | 'DEFAULT' }): Promise<void>
  setResizeMode(options: { mode: 'body' | 'ionic' | 'native' | 'none' }): Promise<void>
  addListener(
    eventName: 'keyboardWillShow' | 'keyboardDidShow',
    listenerFunc: (info: { keyboardHeight: number }) => void,
  ): Promise<CapacitorListenerHandle>
  addListener(
    eventName: 'keyboardWillHide' | 'keyboardDidHide',
    listenerFunc: () => void,
  ): Promise<CapacitorListenerHandle>
}

/**
 * Configuration options for `createCapacitorKeyboardProvider()`.
 */
export interface CapacitorKeyboardConfig {
  /** Explicit platform override (`'ios' | 'android' | 'web'`). */
  platform?: 'ios' | 'android' | 'web'
  /** Optional injected `@capacitor/keyboard` plugin (for tests or custom wrappers). */
  plugin?: CapacitorKeyboardPlugin
}
