/**
 * Types for the Vue detail-page header.
 *
 * @module
 */

import type { VNodeChild } from 'vue'

/** Props accepted by the {@link DetailHeader} component. */
export interface DetailHeaderProps {
  /** Primary heading. Passed as a prop or as the same-named slot — both work. Optional when composing `children`. */
  title?: VNodeChild
  /** Optional subtitle shown below the title. Passed as a prop or a slot. */
  subtitle?: VNodeChild
  /** Optional leading avatar / icon / logo. Passed as a prop or a slot. */
  leading?: VNodeChild
  /** Optional status indicator (e.g. `<StatusBadge>` or `<StatusPill>`). Passed as a prop or a slot. */
  status?: VNodeChild
  /** Right-aligned actions. Passed as a prop or a slot. */
  actions?: VNodeChild
  /** Optional metadata row rendered below the main row (chips / secondary fields). Passed as a prop or a slot. */
  meta?: VNodeChild
  /** Optional search slot (rendered to the left of the actions). Passed as a prop or a slot. */
  search?: VNodeChild
  /** Whether to render with a sticky-top style (position: sticky). */
  sticky?: boolean
  /** Composed header content. */
  children?: VNodeChild
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by {@link DetailHeaderMain}. */
export interface DetailHeaderMainProps {
  /** Main row content. */
  children?: VNodeChild
  /** Extra classes on the main row. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by {@link DetailHeaderTitle}. */
export interface DetailHeaderTitleProps {
  /** Heading content. */
  children?: VNodeChild
  /** Extra classes on the `<h1>` element. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by {@link DetailHeaderSubtitle}. */
export interface DetailHeaderSubtitleProps {
  /** Subtitle content. */
  children?: VNodeChild
  /** Extra classes on the `<p>` element. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by {@link DetailHeaderActions}. */
export interface DetailHeaderActionsProps {
  /** Action controls (search, buttons, menus). */
  children?: VNodeChild
  /** Extra classes on the actions group. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by {@link DetailHeaderMeta}. */
export interface DetailHeaderMetaProps {
  /** Metadata chips or secondary fields. */
  children?: VNodeChild
  /** Extra classes on the meta row. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}
