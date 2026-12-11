/**
 * Type definitions for the Capacitor status bar provider.
 *
 * @module
 */

import type { StatusBarStyle } from '@molecule/app-status-bar'

/** Minimal structural contract for `@capacitor/status-bar`. */
export interface CapacitorStatusBarPlugin {
  setStyle(options: { style: 'DARK' | 'LIGHT' | 'DEFAULT' }): Promise<void>
  setBackgroundColor(options: { color: string }): Promise<void>
  show(options?: { animation?: 'NONE' | 'SLIDE' | 'FADE' }): Promise<void>
  hide(options?: { animation?: 'NONE' | 'SLIDE' | 'FADE' }): Promise<void>
  setOverlaysWebView(options: { overlay: boolean }): Promise<void>
  getInfo(): Promise<{
    visible: boolean
    style: string
    color?: string
    overlays?: boolean
  }>
}

/**
 * Configuration options for `createCapacitorStatusBarProvider()`.
 */
export interface CapacitorStatusBarConfig {
  /** Initial content style (`'dark'` icons/text, `'light'` icons/text, or `'default'`). */
  initialStyle?: StatusBarStyle
  /** Initial background hex color (Android). */
  initialBackgroundColor?: string
  /** Explicit platform override (`'ios' | 'android' | 'web'`). */
  platform?: 'ios' | 'android' | 'web'
  /** Optional injected `@capacitor/status-bar` plugin (for tests or custom wrappers). */
  plugin?: CapacitorStatusBarPlugin
}
