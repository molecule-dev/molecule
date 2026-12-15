/**
 * Shared types for the Vue storefront-chrome primitives — the counterparts of
 * `@molecule/app-storefront-chrome-react`'s types, with node values typed as
 * Vue nodes.
 *
 * @module
 */

import type { VNodeChild } from 'vue'

/** Describes a navigation link rendered in the storefront header nav bar. */
export interface NavLinkSpec {
  to: string
  label: VNodeChild
  /** Visually highlights the link as the current page. */
  active?: boolean
  dataMolId?: string
}

/** Describes an icon-button action (e.g. cart, search) shown in the storefront header. */
export interface NavActionSpec {
  to: string
  /** Material-symbols icon name. */
  icon: string
  ariaLabel: string
  /** Optional numeric badge (e.g. cart count). Hidden when <= 0. */
  badgeCount?: number
  dataMolId?: string
}

/** Describes a single item in the storefront header profile dropdown menu. */
export interface ProfileMenuItem {
  to: string
  label: VNodeChild
  dataMolId?: string
}

/** Describes a single column of links rendered in the storefront footer. */
export interface FooterColumn {
  heading: VNodeChild
  links: { to: string; label: VNodeChild }[]
}

/** Props for {@link StorefrontFooterColumns}. */
export interface StorefrontFooterColumnsProps {
  /** Footer columns grid content. */
  children?: VNodeChild
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link StorefrontFooterBrand}. */
export interface StorefrontFooterBrandProps {
  /** Brand column content (e.g. title and tagline). */
  children?: VNodeChild
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link StorefrontFooterTitle}. */
export interface StorefrontFooterTitleProps {
  /** Brand title / logo mark content. */
  children?: VNodeChild
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link StorefrontFooterTagline}. */
export interface StorefrontFooterTaglineProps {
  /** Tagline copy under the brand mark. */
  children?: VNodeChild
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link StorefrontFooterColumn}. */
export interface StorefrontFooterColumnProps {
  /** Single footer link column content. */
  children?: VNodeChild
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link StorefrontFooterColumnHeading}. */
export interface StorefrontFooterColumnHeadingProps {
  /** Heading for a footer link column. */
  children?: VNodeChild
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link StorefrontFooterBottom}. */
export interface StorefrontFooterBottomProps {
  /** Bottom divider row content (e.g. copyright and legal links). */
  children?: VNodeChild
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link StorefrontFooterCopyright}. */
export interface StorefrontFooterCopyrightProps {
  /** Copyright text content. */
  children?: VNodeChild
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}
