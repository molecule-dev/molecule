import type { JSX } from 'solid-js'

/** Props accepted by the {@link WikiPageHeader} component. */
export interface WikiPageHeaderProps {
  /** Page title. Optional when composing custom `children`. */
  title?: JSX.Element
  /** Optional breadcrumb trail above the title. */
  breadcrumb?: JSX.Element
  /** Version label ("v23", "rev. 2025-04-12"). */
  version?: JSX.Element
  /** Last-updated display (relative or absolute). */
  updatedAt?: JSX.Element
  /** Updated-by author display. */
  updatedBy?: JSX.Element
  /** Tag chips. */
  tags?: JSX.Element
  /** Called when the user clicks Edit. */
  onEdit?: () => void
  /** Called when the user clicks History. */
  onHistory?: () => void
  /** Optional extra right-side actions. */
  extraActions?: JSX.Element
  /** Composed header content. */
  children?: JSX.Element
  /** Extra classes. */
  className?: string
}

/** Props accepted by {@link WikiPageHeaderMain}. */
export interface WikiPageHeaderMainProps {
  /** Main row content (title and actions). */
  children?: JSX.Element
  /** Extra classes on the main row. */
  className?: string
  /** Optional `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by {@link WikiPageHeaderTitle}. */
export interface WikiPageHeaderTitleProps {
  /** Heading content. */
  children?: JSX.Element
  /** Extra classes on the `<h1>` element. */
  className?: string
  /** Optional `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by {@link WikiPageHeaderActions}. */
export interface WikiPageHeaderActionsProps {
  /** Action controls (Edit, History, extra buttons). */
  children?: JSX.Element
  /** Extra classes on the actions group. */
  className?: string
  /** Optional `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by {@link WikiPageHeaderMeta}. */
export interface WikiPageHeaderMetaProps {
  /** Metadata row content (version, updated info, tags). */
  children?: JSX.Element
  /** Extra classes on the meta row. */
  className?: string
  /** Optional `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by {@link WikiPageHeaderTags}. */
export interface WikiPageHeaderTagsProps {
  /** Tag chip elements. */
  children?: JSX.Element
  /** Extra classes on the tags group. */
  className?: string
  /** Optional `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}
