/**
 * Types of `@molecule/app-page-chrome-solid` — the Solid counterpart of
 * `@molecule/app-page-chrome-react`, the same props (React names) and the same
 * DOM for the same input.
 *
 * @module
 */

import type { JSX } from 'solid-js'

/** Props accepted by the {@link PageHeader} component. */
export interface PageHeaderProps {
  /** Primary heading (usually `t('...')`; optional when composing with `children`). */
  title?: JSX.Element
  /** Optional subheading rendered below the title. */
  subtitle?: JSX.Element
  /** Optional leading icon next to the title. */
  icon?: JSX.Element
  /** Optional breadcrumb trail rendered above the title row. */
  breadcrumbs?: JSX.Element
  /** Right-aligned actions (buttons, menus, etc.). */
  actions?: JSX.Element
  /** Optional meta row rendered below the title/subtitle (status chips, timestamps, etc.). */
  meta?: JSX.Element
  /** Composable children (e.g. `<PageHeaderRow>`, `<PageHeaderTitle>`, `<PageHeaderActions>`). */
  children?: JSX.Element
  /**
   * Title emphasis level. Both values resolve their weight through
   * `cm.fontWeight(...)`, so the class is a real, theme-scanned utility.
   * - `'normal'` (default) — 3xl `cm.fontWeight('bold')`, for general /
   *   reusable list-page headers.
   * - `'extrabold'` — the larger 4xl `cm.fontWeight('extrabold')` dashboard
   *   treatment (`font-extrabold` is safelisted by `@molecule/app-ui-tailwind`'s
   *   base.css, so it always generates).
   */
  emphasis?: 'normal' | 'extrabold'
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
  /** Extra classes on the outer wrapper. */
  className?: string
}

/** Props accepted by the {@link PageHeaderRow} component. */
export interface PageHeaderRowProps {
  /** Row contents (heading group on the left, actions on the right). */
  children?: JSX.Element
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by the {@link PageHeaderHeading} component. */
export interface PageHeaderHeadingProps {
  /** Leading icon and title/subtitle stack. */
  children?: JSX.Element
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by the {@link PageHeaderTitle} component. */
export interface PageHeaderTitleProps {
  /** Title emphasis level. Defaults to `'normal'`. */
  emphasis?: 'normal' | 'extrabold'
  /** Heading content. */
  children?: JSX.Element
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by the {@link PageHeaderSubtitle} component. */
export interface PageHeaderSubtitleProps {
  /** Subheading text or nodes. */
  children?: JSX.Element
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by the {@link PageHeaderActions} component. */
export interface PageHeaderActionsProps {
  /** Action controls (buttons, menus). */
  children?: JSX.Element
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by the {@link PageHeaderMeta} component. */
export interface PageHeaderMetaProps {
  /** Metadata chips, timestamps, or status badges. */
  children?: JSX.Element
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by the {@link HeroSection} component. */
export interface HeroSectionProps {
  /** Small eyebrow line above the headline. */
  eyebrow?: JSX.Element
  /** Primary headline (optional when composing with `children`). */
  title?: JSX.Element
  /** Supporting description. */
  description?: JSX.Element
  /** Primary call-to-action. */
  primaryAction?: JSX.Element
  /** Optional secondary call-to-action. */
  secondaryAction?: JSX.Element
  /** Optional visual / illustration slot, positioned to the right at md+. */
  media?: JSX.Element
  /** Composable children (e.g. `<HeroSectionContent>`, `<HeroSectionTitle>`, `<HeroSectionMedia>`). */
  children?: JSX.Element
  /** Horizontal alignment — defaults to `start`. */
  align?: 'start' | 'center'
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by the {@link HeroSectionContent} component. */
export interface HeroSectionContentProps {
  /** Horizontal alignment — defaults to `'start'`. */
  align?: 'start' | 'center'
  /** Column contents (e.g. eyebrow, title, description, actions). */
  children?: JSX.Element
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by the {@link HeroSectionEyebrow} component. */
export interface HeroSectionEyebrowProps {
  /** Eyebrow text or badge. */
  children?: JSX.Element
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by the {@link HeroSectionTitle} component. */
export interface HeroSectionTitleProps {
  /** Primary hero headline. */
  children?: JSX.Element
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by the {@link HeroSectionDescription} component. */
export interface HeroSectionDescriptionProps {
  /** Supporting hero copy. */
  children?: JSX.Element
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by the {@link HeroSectionActions} component. */
export interface HeroSectionActionsProps {
  /** Call-to-action controls. */
  children?: JSX.Element
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by the {@link HeroSectionMedia} component. */
export interface HeroSectionMediaProps {
  /** Visual / illustration content. */
  children?: JSX.Element
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}
