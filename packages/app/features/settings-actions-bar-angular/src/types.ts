/**
 * Types for the Angular settings actions bar.
 *
 * @module
 */

/**
 * Props accepted by {@link SettingsActionsBar} — the same props
 * `@molecule/app-settings-actions-bar-react` accepts. Node-valued props
 * (`error`, `leading`) are projected content in Angular (an input cannot carry
 * a node), so they are typed `unknown`: pass them in the host template
 * (`[slot=error]` / `[slot=leading]`), not as values.
 */
export interface SettingsActionsBarProps {
  /** Called when Save is clicked. */
  onSave: () => void | Promise<void>
  /**
   * Called when Cancel is clicked (with the click event, as React's
   * `onClick={onCancel}` forwards it). Hides Cancel if omitted.
   */
  onCancel?: (event?: MouseEvent) => void
  /** When true, the Save button disables and shows a loading label. */
  loading?: boolean
  /** When true, the Save button is disabled without a loading label. */
  disabled?: boolean
  /** When set, shows a "Saved" badge with the relative time. Epoch ms. */
  savedAt?: number | null
  /** Error text rendered inline (a string input; nodes are `[slot=error]` content). */
  error?: unknown
  /** Sticky-to-bottom. Defaults to true. */
  sticky?: boolean
  /** Content before the buttons (projected as `[slot=leading]`). */
  leading?: unknown
  /** Additional action elements or custom content, projected as default content. */
  children?: unknown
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
