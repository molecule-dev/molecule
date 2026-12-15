/**
 * Types for the Solid settings actions bar.
 *
 * @module
 */

import type { JSX } from 'solid-js'

import type { KitMouseEvent } from '@molecule/app-ui'

/**
 * Props accepted by the {@link SettingsActionsBar} component — the same props
 * `@molecule/app-settings-actions-bar-react` accepts. Node-valued props
 * (`error`, `leading`) take a Solid `JSX.Element` (or a string) instead of a
 * React node.
 */
export interface SettingsActionsBarProps {
  /** Called when Save is clicked. */
  onSave: () => void | Promise<void>
  /**
   * Called when Cancel is clicked (with the click event, as React's
   * `onClick={onCancel}` forwards it). Hides Cancel if omitted.
   */
  onCancel?: (event?: KitMouseEvent) => void
  /** When true, the Save button disables and shows a loading label. */
  loading?: boolean
  /** When true, the Save button is disabled without a loading label. */
  disabled?: boolean
  /** When set, shows a "Saved" badge with the relative time. Epoch ms. */
  savedAt?: number | null
  /** Error text rendered inline. */
  error?: JSX.Element
  /** Sticky-to-bottom. Defaults to true. */
  sticky?: boolean
  /** Additional content rendered before the buttons (status indicator, last-edited info). */
  leading?: JSX.Element
  /** Additional action elements or custom content rendered alongside the action buttons. */
  children?: JSX.Element
  /** Custom label for the Save button (overrides the translated default `'Save changes'`). */
  saveLabel?: string
  /** Custom label for the Save button while `loading` is true (overrides `'Saving…'`). */
  savingLabel?: string
  /** Custom label for the Cancel button (overrides the translated default `'Cancel'`). */
  cancelLabel?: string
  /**
   * Layout variant: `'sticky'` (default) renders a full-width sticky surface bar
   * with top border and padding; `'inline'` omits the surface, border, padding,
   * and sticky positioning so the bar fits inside cards or modals.
   */
  variant?: 'sticky' | 'inline'
  /** Extra classes. */
  className?: string
}
