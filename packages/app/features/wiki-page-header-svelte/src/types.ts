import type { Snippet } from 'svelte'

/** Props accepted by the {@link WikiPageHeader} component. */
export interface WikiPageHeaderProps {
  /** Page title — a snippet or a plain string. Optional when composing custom `children`. */
  title?: Snippet | string
  /** Optional breadcrumb trail above the title — a snippet or a plain string. */
  breadcrumb?: Snippet | string
  /** Version label ("v23", "rev. 2025-04-12") — a snippet or a plain string. */
  version?: Snippet | string
  /** Last-updated display (relative or absolute) — a snippet or a plain string. */
  updatedAt?: Snippet | string
  /** Updated-by author display — a snippet or a plain string. */
  updatedBy?: Snippet | string
  /** Tag chips — a snippet or a plain string. */
  tags?: Snippet | string
  /** Called when the user clicks Edit. */
  onEdit?: () => void
  /** Called when the user clicks History. */
  onHistory?: () => void
  /** Optional extra right-side actions — a snippet or a plain string. */
  extraActions?: Snippet | string
  /** Composed header content. */
  children?: Snippet | string
  /** Extra classes. */
  className?: string
}

/** Props accepted by {@link WikiPageHeaderMain}. */
export interface WikiPageHeaderMainProps {
  /** Main row content (title and actions). */
  children?: Snippet | string
  /** Extra classes on the main row. */
  className?: string
  /** Optional `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by {@link WikiPageHeaderTitle}. */
export interface WikiPageHeaderTitleProps {
  /** Heading content. */
  children?: Snippet | string
  /** Extra classes on the `<h1>` element. */
  className?: string
  /** Optional `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by {@link WikiPageHeaderActions}. */
export interface WikiPageHeaderActionsProps {
  /** Action controls (Edit, History, extra buttons). */
  children?: Snippet | string
  /** Extra classes on the actions group. */
  className?: string
  /** Optional `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by {@link WikiPageHeaderMeta}. */
export interface WikiPageHeaderMetaProps {
  /** Metadata row content (version, updated info, tags). */
  children?: Snippet | string
  /** Extra classes on the meta row. */
  className?: string
  /** Optional `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by {@link WikiPageHeaderTags}. */
export interface WikiPageHeaderTagsProps {
  /** Tag chip elements. */
  children?: Snippet | string
  /** Extra classes on the tags group. */
  className?: string
  /** Optional `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}
