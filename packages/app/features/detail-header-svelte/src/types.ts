import type { Snippet } from 'svelte'

/** Props accepted by the {@link DetailHeader} component. */
export interface DetailHeaderProps {
  /** Primary heading — a snippet or a plain string. Optional when composing `children`. */
  title?: Snippet | string
  /** Optional subtitle shown below the title — a snippet or a plain string. */
  subtitle?: Snippet | string
  /** Optional leading avatar / icon / logo — a snippet or a plain string. */
  leading?: Snippet | string
  /** Optional status indicator (e.g. a `<StatusBadge>`) — a snippet or a plain string. */
  status?: Snippet | string
  /** Right-aligned actions — a snippet or a plain string. */
  actions?: Snippet | string
  /** Optional metadata row rendered below the main row — a snippet or a plain string. */
  meta?: Snippet | string
  /** Optional search slot (rendered to the left of the actions) — a snippet or a plain string. */
  search?: Snippet | string
  /** Whether to render with a sticky-top style (position: sticky). */
  sticky?: boolean
  /** Composed header content. */
  children?: Snippet | string
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by {@link DetailHeaderMain}. */
export interface DetailHeaderMainProps {
  /** Main row content. */
  children?: Snippet | string
  /** Extra classes on the main row. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by {@link DetailHeaderTitle}. */
export interface DetailHeaderTitleProps {
  /** Heading content. */
  children?: Snippet | string
  /** Extra classes on the `<h1>` element. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by {@link DetailHeaderSubtitle}. */
export interface DetailHeaderSubtitleProps {
  /** Subtitle content. */
  children?: Snippet | string
  /** Extra classes on the `<p>` element. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by {@link DetailHeaderActions}. */
export interface DetailHeaderActionsProps {
  /** Action controls (search, buttons, menus). */
  children?: Snippet | string
  /** Extra classes on the actions group. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by {@link DetailHeaderMeta}. */
export interface DetailHeaderMetaProps {
  /** Metadata chips or secondary fields. */
  children?: Snippet | string
  /** Extra classes on the meta row. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}
