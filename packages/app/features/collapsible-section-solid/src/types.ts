/**
 * Types for the Solid collapsible section and show-more toggle.
 *
 * @module
 */

import type { JSX } from 'solid-js'

import type { NodeItems } from '@molecule/app-solid'

/** Props accepted by the {@link CollapsibleSection} component. */
export interface CollapsibleSectionProps {
  /** Section heading — rendered as an expand-toggle button. */
  title?: JSX.Element
  /** Body to show when expanded. */
  children?: JSX.Element
  /** Controlled expansion — if omitted, the component owns state. */
  expanded?: boolean
  /** Initial expanded state when uncontrolled. Defaults to false. */
  defaultExpanded?: boolean
  /** Called when expansion state changes. */
  onExpandedChange?: (expanded: boolean) => void
  /** Optional badge / count shown in the header. */
  badge?: JSX.Element
  /** Optional right-side actions. */
  actions?: JSX.Element
  /** Heading level — affects rendered tag, defaults to 3. */
  level?: 2 | 3 | 4 | 5 | 6
  /**
   * Custom disclosure indicator node, or `null` to omit the default `▾`/`▸`
   * caret completely. Overridden by `renderIndicator` when both are provided.
   */
  indicator?: JSX.Element | null
  /** Render function receiving the current expanded state to render a custom indicator. */
  renderIndicator?: (expanded: boolean) => JSX.Element
  /**
   * When `true`, keeps children mounted inside the body wrapper even while
   * collapsed, toggling the HTML `hidden` attribute instead of unmounting.
   * Defaults to `false`.
   */
  keepMounted?: boolean
  /** Extra classes. */
  className?: string
}

/** Props accepted by the {@link ShowMore} component. */
export interface ShowMoreProps {
  /**
   * Items before truncation: plain JSX, or accessor items (`() => <Row />`), which are created
   * only when shown. A row may have any root, a `<Show>` or a fragment included.
   */
  children?: NodeItems
  /** Number to show initially. Defaults to 3. */
  initialCount?: number
  /** i18n key for the "Show more" label — receives `{ remaining }`. */
  moreKey?: string
  /** i18n key for the "Show less" label. */
  lessKey?: string
  /** Extra classes. */
  className?: string
}

/** Props accepted by the {@link CollapsibleSectionHeader} component. */
export interface CollapsibleSectionHeaderProps {
  /** Header row contents. */
  children?: JSX.Element
  /** Extra classes on the header row. */
  className?: string
  /** Optional `data-mol-id` attribute. */
  dataMolId?: string
}

/** Props accepted by the {@link CollapsibleSectionTitle} component. */
export interface CollapsibleSectionTitleProps {
  /** Section title text or nodes. */
  children?: JSX.Element
  /** Extra classes on the title heading. */
  className?: string
  /** Optional `data-mol-id` attribute. */
  dataMolId?: string
}

/** Props accepted by the {@link CollapsibleSectionActions} component. */
export interface CollapsibleSectionActionsProps {
  /** Action controls rendered beside the section title. */
  children?: JSX.Element
  /** Extra classes on the actions container. */
  className?: string
  /** Optional `data-mol-id` attribute. */
  dataMolId?: string
}

/** Props accepted by the {@link CollapsibleSectionBody} component. */
export interface CollapsibleSectionBodyProps {
  /** Collapsible section body contents. */
  children?: JSX.Element
  /** Extra classes on the body container. */
  className?: string
  /** Optional `data-mol-id` attribute. */
  dataMolId?: string
}
