import type { JSX } from 'solid-js'

/** Props accepted by the {@link DetailHeader} component. */
export interface DetailHeaderProps {
  /** Primary heading. Optional when composing `children`. */
  title?: JSX.Element
  /** Optional subtitle shown below the title. */
  subtitle?: JSX.Element
  /** Optional leading avatar / icon / logo. */
  leading?: JSX.Element
  /** Optional status indicator (e.g. `<StatusBadge>` or `<StatusPill>`). */
  status?: JSX.Element
  /** Right-aligned actions. */
  actions?: JSX.Element
  /** Optional metadata row rendered below the main row (chips / secondary fields). */
  meta?: JSX.Element
  /** Optional search slot (rendered to the left of the actions). */
  search?: JSX.Element
  /** Whether to render with a sticky-top style (position: sticky). */
  sticky?: boolean
  /** Composed header content. */
  children?: JSX.Element
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by {@link DetailHeaderMain}. */
export interface DetailHeaderMainProps {
  /** Main row content. */
  children?: JSX.Element
  /** Extra classes on the main row. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by {@link DetailHeaderTitle}. */
export interface DetailHeaderTitleProps {
  /** Heading content. */
  children?: JSX.Element
  /** Extra classes on the `<h1>` element. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by {@link DetailHeaderSubtitle}. */
export interface DetailHeaderSubtitleProps {
  /** Subtitle content. */
  children?: JSX.Element
  /** Extra classes on the `<p>` element. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by {@link DetailHeaderActions}. */
export interface DetailHeaderActionsProps {
  /** Action controls (search, buttons, menus). */
  children?: JSX.Element
  /** Extra classes on the actions group. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by {@link DetailHeaderMeta}. */
export interface DetailHeaderMetaProps {
  /** Metadata chips or secondary fields. */
  children?: JSX.Element
  /** Extra classes on the meta row. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}
