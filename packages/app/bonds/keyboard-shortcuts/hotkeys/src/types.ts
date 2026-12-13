/**
 * Configuration for the hotkeys provider.
 *
 * @module
 */

import type { KeyboardShortcutFilter } from '@molecule/app-keyboard-shortcuts'

/**
 * Provider-specific configuration options.
 */
export interface HotkeysConfig {
  /**
   * hotkeys-js scope assigned to shortcuts registered without their own
   * `scope`, and set as the active scope when the provider is created. Defaults
   * to `'all'` (shortcuts under `'all'` fire regardless of the active scope).
   */
  defaultScope?: string

  /** Whether shortcuts are enabled initially. Defaults to `true`. */
  enabled?: boolean

  /**
   * Optional predicate evaluated before a shortcut handler runs. Return `false`
   * to skip invoking the handler (and skip `preventDefault()`).
   */
  filter?: KeyboardShortcutFilter

  /**
   * When `true`, skips `Escape` shortcuts while an open overlay
   * (`[role="dialog"], [role="menu"], [role="listbox"]`) is present in the
   * document so overlays can handle `Escape` first. Defaults to `false`.
   */
  yieldEscapeToOverlays?: boolean

  /**
   * When `true`, skips `Enter` and `Space` (`' '` / `'space'`) shortcuts when
   * `event.target` is inside an interactive activation control
   * (`a, button, summary, [role="button"]`) so native control activation is not
   * hijacked. Defaults to `false`.
   */
  ignoreActivationOnControls?: boolean
}
