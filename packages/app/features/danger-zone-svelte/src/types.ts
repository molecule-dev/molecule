/**
 * Types for the Svelte destructive-action primitives.
 *
 * @module
 */

import type { Snippet } from 'svelte'

import type { ReactNodeProp } from './node-prop.js'

/** Props accepted by the {@link DangerZoneSection} component. */
export interface DangerZoneSectionProps {
  /** Section title. */
  title?: ReactNodeProp
  /** Explanation of the destructive action. */
  description?: ReactNodeProp
  /** Label on the action button (e.g. "Delete account"). */
  actionLabel?: ReactNodeProp
  /** Called when the button is clicked. */
  onAction?: (event: MouseEvent) => void
  /** When true, the button disables and shows a loading label. */
  loading?: boolean
  /** When true, the button is disabled without loading. */
  disabled?: boolean
  /** Additional content between description and button (e.g. a confirm-text input), or composed sub-components when legacy slot props are omitted. */
  children?: Snippet | string
  /** Extra classes on the Card. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by {@link DangerZoneSectionHeader}. */
export interface DangerZoneSectionHeaderProps {
  /** Header content (e.g. {@link DangerZoneSectionTitle} and {@link DangerZoneSectionDescription}). */
  children?: Snippet | string
  /** Extra classes on the header element. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by {@link DangerZoneSectionTitle}. */
export interface DangerZoneSectionTitleProps {
  /** Title content. */
  children?: Snippet | string
  /** Extra classes on the heading element. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by {@link DangerZoneSectionDescription}. */
export interface DangerZoneSectionDescriptionProps {
  /** Description content. */
  children?: Snippet | string
  /** Extra classes on the paragraph element. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by {@link DangerZoneSectionActions}. */
export interface DangerZoneSectionActionsProps {
  /** Action controls (e.g. destructive `<Button>`). */
  children?: Snippet | string
  /** Extra classes on the actions row. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}
