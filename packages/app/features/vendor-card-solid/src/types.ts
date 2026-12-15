/**
 * Types for the Solid vendor / seller profile card.
 *
 * @module
 */

import type { JSX } from 'solid-js'

/** Props accepted by the {@link VendorCard} component. */
export interface VendorCardProps {
  /** Content to compose directly inside the card. */
  children?: JSX.Element
  /** Vendor / seller display name. */
  name?: JSX.Element
  /** Optional logo URL — falls back to Avatar text initials. */
  logoSrc?: string
  /** Tagline / one-liner. */
  description?: JSX.Element
  /** 0-5 average rating. */
  rating?: number
  /** Total review count. */
  reviewCount?: number
  /** Member-since date display. */
  memberSince?: JSX.Element
  /** Optional badges row (Verified, Top seller, etc.). */
  badges?: JSX.Element
  /** Right-side actions (Follow, Message, Visit shop). */
  actions?: JSX.Element
  /** Optional click handler on the body. */
  onClick?: () => void
  /** Extra classes. */
  className?: string
}

/** Content and attributes shared by all vendor card regions. */
export interface VendorCardRegionProps extends Pick<VendorCardProps, 'children' | 'className'> {
  /** Identifier for the region element. */
  dataMolId?: string
}

/** Props for {@link VendorCardBody}. */
export type VendorCardBodyProps = VendorCardRegionProps

/** Props for {@link VendorCardHeader}. */
export type VendorCardHeaderProps = VendorCardRegionProps

/** Props for {@link VendorCardTitle}. */
export type VendorCardTitleProps = VendorCardRegionProps

/** Props for {@link VendorCardDescription}. */
export type VendorCardDescriptionProps = VendorCardRegionProps

/** Props for {@link VendorCardMeta}. */
export type VendorCardMetaProps = VendorCardRegionProps

/** Props for {@link VendorCardActions}. */
export type VendorCardActionsProps = VendorCardRegionProps
