/**
 * Types for the Vue collapsible section and show-more toggle.
 *
 * @module
 */

import type { VNodeChild } from 'vue'

/** Props accepted by the {@link CollapsibleSection} component. */
export interface CollapsibleSectionProps {
  /**
   * Section heading — rendered as an expand-toggle button. Passed as a prop or
   * as the same-named slot — both work.
   */
  title?: VNodeChild
  /** Body to show when expanded — the DEFAULT slot. */
  children?: VNodeChild
  /** Controlled expansion — if omitted, the component owns state. */
  expanded?: boolean
  /** Initial expanded state when uncontrolled. Defaults to false. */
  defaultExpanded?: boolean
  /** Called when expansion state changes. */
  onExpandedChange?: (expanded: boolean) => void
  /** Optional badge / count shown in the header (prop or the same-named slot). */
  badge?: VNodeChild
  /** Optional right-side actions (prop or the same-named slot). */
  actions?: VNodeChild
  /** Heading level — affects rendered tag, defaults to 3. */
  level?: 2 | 3 | 4 | 5 | 6
  /**
   * Custom disclosure indicator node, or `null` to omit the default `▾`/`▸`
   * caret completely. Overridden by `renderIndicator` when both are provided.
   */
  indicator?: VNodeChild | null
  /** Render function receiving the current expanded state to render a custom indicator. */
  renderIndicator?: (expanded: boolean) => VNodeChild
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
  /** Items before truncation — the DEFAULT slot. */
  children?: VNodeChild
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
  children?: VNodeChild
  /** Extra classes on the header row. */
  className?: string
  /** Optional `data-mol-id` attribute. */
  dataMolId?: string
}

/** Props accepted by the {@link CollapsibleSectionTitle} component. */
export interface CollapsibleSectionTitleProps {
  /** Section title text or nodes. */
  children?: VNodeChild
  /** Extra classes on the title heading. */
  className?: string
  /** Optional `data-mol-id` attribute. */
  dataMolId?: string
}

/** Props accepted by the {@link CollapsibleSectionActions} component. */
export interface CollapsibleSectionActionsProps {
  /** Action controls rendered beside the section title. */
  children?: VNodeChild
  /** Extra classes on the actions container. */
  className?: string
  /** Optional `data-mol-id` attribute. */
  dataMolId?: string
}

/** Props accepted by the {@link CollapsibleSectionBody} component. */
export interface CollapsibleSectionBodyProps {
  /** Collapsible section body contents. */
  children?: VNodeChild
  /** Extra classes on the body container. */
  className?: string
  /** Optional `data-mol-id` attribute. */
  dataMolId?: string
}
