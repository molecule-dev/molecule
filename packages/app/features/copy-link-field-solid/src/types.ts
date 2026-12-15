/**
 * Types for the Solid copy-link field.
 *
 * @module
 */

import type { JSX } from 'solid-js'

/** Props for the {@link CopyLinkField} component. */
export interface CopyLinkFieldProps {
  /** Value to display (and copy on click). */
  value: string
  /** Optional label above the field. */
  label?: string
  /** Called after a successful copy. */
  onCopy?: () => void
  /** How long the "Copied!" state lingers (ms). Defaults to 1500. */
  feedbackMs?: number
  /** Size of the copy button. Defaults to `'sm'`. */
  size?: 'sm' | 'md'
  /** Extra classes. */
  className?: string
  /** Optional composable child content rendered below the link row. */
  children?: JSX.Element
}
