/**
 * Types of `@molecule/app-collapsible-section-angular` — the Angular
 * counterpart of `@molecule/app-collapsible-section-react`, same props and DOM.
 *
 * @module
 */

import type { TemplateRef } from '@angular/core'

/** Props accepted by the {@link CollapsibleSection} component. */
export interface CollapsibleSectionProps {
  /**
   * Section heading — rendered as an expand-toggle button. Text or a
   * `<ng-template>` ref as the `title` input, or `[slot=title]` content.
   */
  title?: TemplateRef<unknown> | string | null
  /** Body to show when expanded — projected as the element's default content. */
  children?: unknown
  /** Controlled expansion — if omitted, the component owns state. */
  expanded?: boolean
  /** Initial expanded state when uncontrolled. Defaults to false. */
  defaultExpanded?: boolean
  /** Called when expansion state changes. */
  onExpandedChange?: (expanded: boolean) => void
  /** Optional badge / count shown in the header (text, a template ref, or `[slot=badge]`). */
  badge?: TemplateRef<unknown> | string | null
  /** Optional right-side actions (text, a template ref, or `[slot=actions]`). */
  actions?: TemplateRef<unknown> | string | null
  /** Heading level — affects rendered tag, defaults to 3. */
  level?: 2 | 3 | 4 | 5 | 6
  /**
   * Custom disclosure indicator (text or a `<ng-template>` ref), or `null` to
   * omit the default `▾`/`▸` caret completely. Overridden by `renderIndicator`
   * when both are provided.
   */
  indicator?: TemplateRef<unknown> | string | null
  /**
   * Custom indicator renderer — a `<ng-template>` receiving `{ $implicit: boolean }`
   * or a function `(expanded: boolean) => string | TemplateRef<unknown> | null | undefined`.
   */
  renderIndicator?:
    | TemplateRef<{ $implicit: boolean }>
    | ((expanded: boolean) => string | TemplateRef<unknown> | null | undefined)
    | null
  /**
   * When `true`, keeps children mounted inside the body wrapper even while
   * collapsed, toggling the HTML `hidden` attribute instead of detaching.
   * Defaults to `false`.
   */
  keepMounted?: boolean
  /** Extra classes. */
  className?: string
}

/** Props accepted by the {@link ShowMore} component. */
export interface ShowMoreProps {
  /** Items before truncation — projected as the element's default content. */
  children?: unknown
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
  children?: unknown
  /** Extra classes on the header row. */
  className?: string
  /** Optional `data-mol-id` attribute. */
  dataMolId?: string
}

/** Props accepted by the {@link CollapsibleSectionTitle} component. */
export interface CollapsibleSectionTitleProps {
  /** Section title text or nodes. */
  children?: unknown
  /** Extra classes on the title heading. */
  className?: string
  /** Optional `data-mol-id` attribute. */
  dataMolId?: string
}

/** Props accepted by the {@link CollapsibleSectionActions} component. */
export interface CollapsibleSectionActionsProps {
  /** Action controls rendered beside the section title. */
  children?: unknown
  /** Extra classes on the actions container. */
  className?: string
  /** Optional `data-mol-id` attribute. */
  dataMolId?: string
}

/** Props accepted by the {@link CollapsibleSectionBody} component. */
export interface CollapsibleSectionBodyProps {
  /** Collapsible section body contents. */
  children?: unknown
  /** Extra classes on the body container. */
  className?: string
  /** Optional `data-mol-id` attribute. */
  dataMolId?: string
}
