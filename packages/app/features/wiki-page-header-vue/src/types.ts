/**
 * Types of `@molecule/app-wiki-page-header-vue` — the Vue counterpart of
 * `@molecule/app-wiki-page-header-react`, same props and DOM.
 *
 * @module
 */

import type { VNodeChild } from 'vue'

/** Props accepted by the {@link WikiPageHeader} component (React's names). */
export interface WikiPageHeaderProps {
  /** Page title. Optional when composing custom `children`. */
  title?: VNodeChild
  /** Optional breadcrumb trail above the title. */
  breadcrumb?: VNodeChild | null
  /** Version label ("v23", "rev. 2025-04-12"). */
  version?: VNodeChild | null
  /** Last-updated display (relative or absolute). */
  updatedAt?: VNodeChild | null
  /** Updated-by author display. */
  updatedBy?: VNodeChild | null
  /** Tag chips. */
  tags?: VNodeChild | null
  /** Called when the user clicks Edit. */
  onEdit?: () => void
  /** Called when the user clicks History. */
  onHistory?: () => void
  /** Optional extra right-side actions. */
  extraActions?: VNodeChild | null
  /** Composed header content. */
  children?: VNodeChild
  /** Extra classes. */
  className?: string
}

/** Props accepted by {@link WikiPageHeaderMain}. */
export interface WikiPageHeaderMainProps {
  /** Main row content (title and actions). */
  children?: VNodeChild
  /** Extra classes on the main row. */
  className?: string
  /** Optional `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by {@link WikiPageHeaderTitle}. */
export interface WikiPageHeaderTitleProps {
  /** Heading content. */
  children?: VNodeChild
  /** Extra classes on the `<h1>` element. */
  className?: string
  /** Optional `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by {@link WikiPageHeaderActions}. */
export interface WikiPageHeaderActionsProps {
  /** Action controls (Edit, History, extra buttons). */
  children?: VNodeChild
  /** Extra classes on the actions group. */
  className?: string
  /** Optional `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by {@link WikiPageHeaderMeta}. */
export interface WikiPageHeaderMetaProps {
  /** Metadata row content (version, updated info, tags). */
  children?: VNodeChild
  /** Extra classes on the meta row. */
  className?: string
  /** Optional `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by {@link WikiPageHeaderTags}. */
export interface WikiPageHeaderTagsProps {
  /** Tag chip elements. */
  children?: VNodeChild
  /** Extra classes on the tags group. */
  className?: string
  /** Optional `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}
