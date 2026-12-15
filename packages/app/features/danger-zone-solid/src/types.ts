/**
 * Types for the Solid destructive-action primitives.
 *
 * @module
 */

import type { JSX } from 'solid-js'

import type { KitMouseEvent } from '@molecule/app-ui'

/** Props accepted by the {@link DangerZoneSection} component. */
export interface DangerZoneSectionProps {
  /** Section title. */
  title?: JSX.Element
  /** Explanation of the destructive action. */
  description?: JSX.Element
  /** Label on the action button (e.g. "Delete account"). */
  actionLabel?: JSX.Element
  /** Called when the button is clicked. */
  onAction?: (event: KitMouseEvent) => void
  /** When true, the button disables and shows a loading label. */
  loading?: boolean
  /** When true, the button is disabled without loading. */
  disabled?: boolean
  /** Additional content between description and button (e.g. a confirm-text input), or composed sub-components when legacy slot props are omitted. */
  children?: JSX.Element
  /** Extra classes on the Card. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by {@link DangerZoneSectionHeader}. */
export interface DangerZoneSectionHeaderProps {
  /** Header content (e.g. {@link DangerZoneSectionTitle} and {@link DangerZoneSectionDescription}). */
  children?: JSX.Element
  /** Extra classes on the header element. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by {@link DangerZoneSectionTitle}. */
export interface DangerZoneSectionTitleProps {
  /** Title content. */
  children?: JSX.Element
  /** Extra classes on the heading element. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by {@link DangerZoneSectionDescription}. */
export interface DangerZoneSectionDescriptionProps {
  /** Description content. */
  children?: JSX.Element
  /** Extra classes on the paragraph element. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by {@link DangerZoneSectionActions}. */
export interface DangerZoneSectionActionsProps {
  /** Action controls (e.g. destructive `<Button>`). */
  children?: JSX.Element
  /** Extra classes on the actions row. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}
