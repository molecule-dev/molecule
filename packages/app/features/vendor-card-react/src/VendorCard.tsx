import type { JSX, ReactNode } from 'react'

import { slot } from '@molecule/app-react/render'
import { getClassMap } from '@molecule/app-ui'
import { Avatar, Card } from '@molecule/app-ui-react'
import { Box, Text } from '@molecule/app-ui-react/elements'

/** Props for the {@link VendorCard} component. */
export interface VendorCardProps {
  /** Content to compose directly inside the card. */
  children?: ReactNode
  /** Vendor / seller display name. */
  name?: ReactNode
  /** Optional logo URL — falls back to Avatar text initials. */
  logoSrc?: string
  /** Tagline / one-liner. */
  description?: ReactNode
  /** 0-5 average rating. */
  rating?: number
  /** Total review count. */
  reviewCount?: number
  /** Member-since date display. */
  memberSince?: ReactNode
  /** Optional badges row (Verified, Top seller, etc.). */
  badges?: ReactNode
  /** Right-side actions (Follow, Message, Visit shop). */
  actions?: ReactNode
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

/**
 * Main flexible body column of a vendor card.
 * @param props - Content and attributes for the region.
 * @returns The rendered region.
 */
export function VendorCardBody({
  children,
  className,
  dataMolId,
}: VendorCardBodyProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box as="div" className={cm.cn(cm.flex1, cm.stack(2), className)} data-mol-id={dataMolId}>
      {children}
    </Box>
  )
}

/**
 * Semantic header grouping the vendor title and description.
 * @param props - Content and attributes for the region.
 * @returns The rendered region.
 */
export function VendorCardHeader({
  children,
  className,
  dataMolId,
}: VendorCardHeaderProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box as="header" className={cm.cn(cm.stack(0), className)} data-mol-id={dataMolId}>
      {children}
    </Box>
  )
}

/**
 * Vendor name heading inside {@link VendorCardHeader}.
 * @param props - Content and attributes for the region.
 * @returns The rendered region.
 */
export function VendorCardTitle({
  children,
  className,
  dataMolId,
}: VendorCardTitleProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Text
      as="h3"
      className={cm.cn(cm.textSize('lg'), cm.fontWeight('bold'), className)}
      data-mol-id={dataMolId}
    >
      {children}
    </Text>
  )
}

/**
 * Vendor tagline or short description inside {@link VendorCardHeader}.
 * @param props - Content and attributes for the region.
 * @returns The rendered region.
 */
export function VendorCardDescription({
  children,
  className,
  dataMolId,
}: VendorCardDescriptionProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Text as="p" className={cm.cn(cm.textSize('sm'), className)} data-mol-id={dataMolId}>
      {children}
    </Text>
  )
}

/**
 * Wrapping metadata row for ratings, tenure, and badges.
 * @param props - Content and attributes for the region.
 * @returns The rendered region.
 */
export function VendorCardMeta({
  children,
  className,
  dataMolId,
}: VendorCardMetaProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box
      as="div"
      className={cm.cn(cm.flex({ align: 'center', gap: 'sm', wrap: 'wrap' }), className)}
      data-mol-id={dataMolId}
    >
      {children}
    </Box>
  )
}

/**
 * Action row for follow, message, or shop controls.
 * @param props - Content and attributes for the region.
 * @returns The rendered region.
 */
export function VendorCardActions({
  children,
  className,
  dataMolId,
}: VendorCardActionsProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box
      as="div"
      className={cm.cn(cm.flex({ align: 'center', gap: 'sm' }), className)}
      data-mol-id={dataMolId}
    >
      {children}
    </Box>
  )
}

/**
 * Vendor / seller / agent profile card. Used in marketplaces, agent
 * directories, multi-tenant catalogs.
 * @param props - Component props (see {@link VendorCardProps}).
 */
export function VendorCard({
  children,
  name,
  logoSrc,
  description: descriptionProp,
  rating,
  reviewCount,
  memberSince: memberSinceProp,
  badges,
  actions: actionsProp,
  onClick,
  className,
}: VendorCardProps): JSX.Element {
  const description = slot(descriptionProp)
  const memberSince = slot(memberSinceProp)
  const actions = slot(actionsProp)
  const cm = getClassMap()
  const displayName = typeof name === 'string' ? name : 'Vendor'
  const hasChildren = slot(children) != null
  const hasLegacy =
    slot(name) != null ||
    description != null ||
    logoSrc !== undefined ||
    rating !== undefined ||
    reviewCount !== undefined ||
    memberSince != null ||
    slot(badges) != null ||
    actions != null
  const showLegacy = !hasChildren || hasLegacy
  return (
    <Card className={className} onClick={onClick}>
      {showLegacy && (
        <Box as="div" className={cm.flex({ align: 'start', gap: 'md' })}>
          <Avatar src={logoSrc} alt={displayName} name={displayName} size="lg" />
          <Box as="div" className={cm.cn(cm.flex1, cm.stack(2))}>
            <Box as="header">
              <Text as="h3" className={cm.cn(cm.textSize('lg'), cm.fontWeight('bold'))}>
                {name}
              </Text>
              {description && (
                <Text as="p" className={cm.textSize('sm')}>
                  {description}
                </Text>
              )}
            </Box>
            <Box as="div" className={cm.flex({ align: 'center', gap: 'sm', wrap: 'wrap' })}>
              {rating !== undefined && (
                <Box
                  as="span"
                  className={cm.cn(cm.flex({ align: 'center', gap: 'xs' }), cm.textSize('sm'))}
                >
                  <Text as="span" aria-hidden>
                    ★
                  </Text>
                  <Text as="span" className={cm.fontWeight('semibold')}>
                    {rating.toFixed(1)}
                  </Text>
                  {reviewCount !== undefined && <Text as="span">({reviewCount})</Text>}
                </Box>
              )}
              {memberSince && (
                <Box as="span" className={cm.textSize('xs')}>
                  · {memberSince}
                </Box>
              )}
              {badges}
            </Box>
            {actions && (
              <Box as="div" className={cm.flex({ align: 'center', gap: 'sm' })}>
                {actions}
              </Box>
            )}
          </Box>
        </Box>
      )}
      {children}
    </Card>
  )
}
