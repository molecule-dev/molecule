/**
 * Types for the Svelte labeled progress bar — `@molecule/app-progress-bar-react`'s
 * prop shapes with Svelte's snippet type.
 *
 * @module
 */

import type { Snippet } from 'svelte'

/** Props accepted by the {@link ProgressBar} component. */
export interface ProgressBarProps {
  /** Current numeric value. */
  value: number
  /** Maximum (defaults to 100). */
  max?: number
  /** Optional label rendered above the track: a snippet, or a plain string. */
  label?: Snippet | string
  /** Optional value display on the right of the label row: a snippet, or a plain string. */
  valueLabel?: Snippet | string
  /**
   * Element id the track is named by (`aria-labelledby`). Wins over `label`
   * and the default accessible name — `ProgressCard` points it at its title.
   */
  labelledBy?: string
  /** Element id the track is described by (`aria-describedby`). */
  describedBy?: string
  /** Size preset — maps to ClassMap `progressHeight`. */
  size?: 'sm' | 'md' | 'lg'
  /** Color variant — maps to ClassMap `progressColor`. */
  color?: 'primary' | 'success' | 'warning' | 'error' | 'info'
  /** Extra classes on the outer wrapper. */
  className?: string
  /** Optional content rendered below the track. */
  children?: Snippet | string
}

/** Props accepted by the {@link ProgressCard} component. */
export interface ProgressCardProps {
  /** Card title: a snippet, or a plain string (optional when composing with `children`). */
  title?: Snippet | string
  /** Optional supporting description below the title: a snippet, or a plain string. */
  description?: Snippet | string
  /** Optional icon shown in the card header: a snippet, or a plain string. */
  icon?: Snippet | string
  /** Current value (optional when composing with `children`). */
  value?: number
  /** Maximum (defaults to 100). */
  max?: number
  /** Value display on the right of the header (e.g. "73%"): a snippet, or a plain string. */
  valueLabel?: Snippet | string
  /** ProgressBar color. */
  color?: 'primary' | 'success' | 'warning' | 'error' | 'info'
  /** Extra classes on the Card wrapper. */
  className?: string
  /** Custom card composition or additional content rendered below the bar. */
  children?: Snippet | string
}

/** Props accepted by {@link ProgressCardHeader}. */
export interface ProgressCardHeaderProps {
  /** Content of the header row. */
  children?: Snippet | string
  /** Extra classes on the header row. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by {@link ProgressCardHeading}. */
export interface ProgressCardHeadingProps {
  /** Content of the heading group. */
  children?: Snippet | string
  /** Extra classes on the heading group. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by {@link ProgressCardTitle}. */
export interface ProgressCardTitleProps {
  /** Optional element id (e.g. for linking a `ProgressBar`'s `labelledBy`). */
  id?: string
  /** Content of the title heading. */
  children?: Snippet | string
  /** Extra classes on the title heading. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by {@link ProgressCardDescription}. */
export interface ProgressCardDescriptionProps {
  /** Optional element id (e.g. for linking a `ProgressBar`'s `describedBy`). */
  id?: string
  /** Content of the description paragraph. */
  children?: Snippet | string
  /** Extra classes on the description paragraph. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by {@link ProgressCardValue}. */
export interface ProgressCardValueProps {
  /** Content of the value display. */
  children?: Snippet | string
  /** Extra classes on the value display. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by {@link ProgressCardFooter}. */
export interface ProgressCardFooterProps {
  /** Content of the footer row. */
  children?: Snippet | string
  /** Extra classes on the footer row. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}
