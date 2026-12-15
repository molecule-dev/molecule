/**
 * Types of `@molecule/app-page-chrome-vue` — the Vue counterpart of
 * `@molecule/app-page-chrome-react`, the same props (React names) and the same
 * DOM for the same input.
 *
 * @module
 */

import type { VNodeChild } from 'vue'

/** Props accepted by the {@link PageHeader} component. */
export interface PageHeaderProps {
  /** Primary heading (usually `t('...')`). Passed as a prop or as the same-named slot. */
  title?: VNodeChild
  /** Optional subheading rendered below the title. Prop or same-named slot. */
  subtitle?: VNodeChild
  /** Optional leading icon next to the title. Prop or same-named slot. */
  icon?: VNodeChild
  /** Optional breadcrumb trail rendered above the title row. Prop or same-named slot. */
  breadcrumbs?: VNodeChild
  /** Right-aligned actions (buttons, menus, etc.). Prop or same-named slot. */
  actions?: VNodeChild
  /** Optional meta row rendered below the title/subtitle. Prop or same-named slot. */
  meta?: VNodeChild
  /** Composable children (e.g. `<PageHeaderRow>`, `<PageHeaderTitle>`, `<PageHeaderActions>`). */
  children?: VNodeChild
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
  children?: VNodeChild
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by the {@link PageHeaderHeading} component. */
export interface PageHeaderHeadingProps {
  /** Leading icon and title/subtitle stack. */
  children?: VNodeChild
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
  children?: VNodeChild
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by the {@link PageHeaderSubtitle} component. */
export interface PageHeaderSubtitleProps {
  /** Subheading text or nodes. */
  children?: VNodeChild
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by the {@link PageHeaderActions} component. */
export interface PageHeaderActionsProps {
  /** Action controls (buttons, menus). */
  children?: VNodeChild
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by the {@link PageHeaderMeta} component. */
export interface PageHeaderMetaProps {
  /** Metadata chips, timestamps, or status badges. */
  children?: VNodeChild
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by the {@link HeroSection} component. */
export interface HeroSectionProps {
  /** Small eyebrow line above the headline. Prop or same-named slot. */
  eyebrow?: VNodeChild
  /** Primary headline. Prop or same-named slot. */
  title?: VNodeChild
  /** Supporting description. Prop or same-named slot. */
  description?: VNodeChild
  /** Primary call-to-action. Prop or same-named slot. */
  primaryAction?: VNodeChild
  /** Optional secondary call-to-action. Prop or same-named slot. */
  secondaryAction?: VNodeChild
  /** Optional visual / illustration slot, positioned to the right at md+. Prop or same-named slot. */
  media?: VNodeChild
  /** Composable children (e.g. `<HeroSectionContent>`, `<HeroSectionTitle>`, `<HeroSectionMedia>`). */
  children?: VNodeChild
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
  children?: VNodeChild
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by the {@link HeroSectionEyebrow} component. */
export interface HeroSectionEyebrowProps {
  /** Eyebrow text or badge. */
  children?: VNodeChild
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by the {@link HeroSectionTitle} component. */
export interface HeroSectionTitleProps {
  /** Primary hero headline. */
  children?: VNodeChild
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by the {@link HeroSectionDescription} component. */
export interface HeroSectionDescriptionProps {
  /** Supporting hero copy. */
  children?: VNodeChild
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by the {@link HeroSectionActions} component. */
export interface HeroSectionActionsProps {
  /** Call-to-action controls. */
  children?: VNodeChild
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by the {@link HeroSectionMedia} component. */
export interface HeroSectionMediaProps {
  /** Visual / illustration content. */
  children?: VNodeChild
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}
