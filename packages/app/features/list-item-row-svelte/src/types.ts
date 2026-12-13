/**
 * Types for the Svelte generic list-item row.
 *
 * @module
 */

import type { Snippet } from 'svelte'

import type { OptimisticToggleButtonProps } from '@molecule/app-ui-svelte'

/** Per-slot class name overrides for {@link ListItemRow}. */
export interface ListItemRowClassNames {
  /** Extra classes for the outer row wrapper. */
  root?: string
  /** Extra classes for the title line. */
  title?: string
  /** Extra classes for the subtitle line. */
  subtitle?: string
  /** Extra classes for the metadata line. */
  metadata?: string
  /** Extra classes for the leading slot wrapper. */
  leading?: string
  /** Extra classes for the actions wrapper. */
  actions?: string
}

/** Props accepted by the {@link ListItemRow} component. */
export interface ListItemRowProps {
  /** Title — first line. A snippet renders inline. */
  title: Snippet | string | number
  /** Optional second line (excerpt, description). A snippet renders inline. */
  subtitle?: Snippet | string | number
  /** Optional third line (metadata — timestamps, counts, tags). A snippet renders inline. */
  metadata?: Snippet | string | number
  /** Optional leading slot — icon, avatar, thumbnail image. A snippet renders inline. */
  leading?: Snippet | string | number
  /** Optional right-side actions (buttons, action menu). A snippet renders inline. */
  actions?: Snippet | string | number
  /** Loaded boolean action rendered as its own native button, independently of read-only metadata. */
  toggle?: OptimisticToggleButtonProps
  /**
   * Called when the row is activated. The whole row is clickable through a
   * transparent native button over it, named by the title; the inner controls
   * (the `actions` slot) sit above it and keep their own clicks.
   */
  onClick?: () => void
  /**
   * Destination URL. When set and not `disabled`, renders the full-row hit
   * target as a native `<a>` named by the title (also invoking `onClick` if
   * given).
   */
  href?: string
  /** When true, sets `aria-current="true"` on the row — no built-in visual highlight; style it via `className` or host CSS. */
  selected?: boolean
  /** When true, renders in a disabled visual state. */
  disabled?: boolean
  /** Dense vs comfortable spacing. Defaults to `'comfortable'`. */
  density?: 'comfortable' | 'compact'
  /** Extra classes. */
  className?: string
  /** Per-slot class name overrides. */
  classNames?: ListItemRowClassNames
}
