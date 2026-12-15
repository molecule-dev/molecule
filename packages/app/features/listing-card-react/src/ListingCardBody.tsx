import type { JSX, ReactNode } from 'react'

import { slot } from '@molecule/app-react/render'
import { getClassMap } from '@molecule/app-ui'
import { Box, Text } from '@molecule/app-ui-react/elements'

/** Props for {@link ListingCardTitle}. */
export interface ListingCardTitleProps {
  /** Title content. */
  children?: ReactNode
  /** Extra classes. */
  className?: string
  /** Optional `data-mol-id` identifier. */
  dataMolId?: string
}

/** Props for {@link ListingCardSubtitle}. */
export interface ListingCardSubtitleProps {
  /** Subtitle content. */
  children?: ReactNode
  /** Extra classes. */
  className?: string
  /** Optional `data-mol-id` identifier. */
  dataMolId?: string
}

/** Props for {@link ListingCardPrice}. */
export interface ListingCardPriceProps {
  /** Price or metric content. */
  children?: ReactNode
  /** Extra classes. */
  className?: string
  /** Optional `data-mol-id` identifier. */
  dataMolId?: string
}

/** Props for {@link ListingCardMeta}. */
export interface ListingCardMetaProps {
  /** Metadata row content (rating, availability, badges). */
  children?: ReactNode
  /** Extra classes. */
  className?: string
  /** Optional `data-mol-id` identifier. */
  dataMolId?: string
}

/** Props for {@link ListingCardBody}. */
export interface ListingCardBodyProps {
  /** Composed body content (e.g. {@link ListingCardTitle}, {@link ListingCardSubtitle}, {@link ListingCardPrice}, {@link ListingCardMeta}). */
  children?: ReactNode
  /** Primary title / name. */
  title?: ReactNode
  /** Secondary line (subtitle, location, category). */
  subtitle?: ReactNode
  /** Price / metric line. */
  price?: ReactNode
  /** Optional extras row (rating, availability, badges). */
  meta?: ReactNode
  /** Extra classes. */
  className?: string
}

/**
 * Title heading region of a {@link ListingCardBody}.
 * @param props - Component props (see {@link ListingCardTitleProps}).
 * @returns The rendered title heading.
 */
export function ListingCardTitle({
  children,
  className,
  dataMolId,
}: ListingCardTitleProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Text
      as="h3"
      data-mol-id={dataMolId}
      className={cm.cn(cm.textSize('base'), cm.fontWeight('semibold'), className)}
    >
      {children}
    </Text>
  )
}

/**
 * Secondary subtitle line of a {@link ListingCardBody}.
 * @param props - Component props (see {@link ListingCardSubtitleProps}).
 * @returns The rendered subtitle line.
 */
export function ListingCardSubtitle({
  children,
  className,
  dataMolId,
}: ListingCardSubtitleProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Text as="p" data-mol-id={dataMolId} className={cm.cn(cm.textSize('sm'), className)}>
      {children}
    </Text>
  )
}

/**
 * Price or primary metric line of a {@link ListingCardBody}.
 * @param props - Component props (see {@link ListingCardPriceProps}).
 * @returns The rendered price line.
 */
export function ListingCardPrice({
  children,
  className,
  dataMolId,
}: ListingCardPriceProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Text
      as="p"
      data-mol-id={dataMolId}
      className={cm.cn(cm.textSize('lg'), cm.fontWeight('bold'), className)}
    >
      {children}
    </Text>
  )
}

/**
 * Metadata row of a {@link ListingCardBody} (ratings, availability, badges).
 * @param props - Component props (see {@link ListingCardMetaProps}).
 * @returns The rendered metadata row.
 */
export function ListingCardMeta({
  children,
  className,
  dataMolId,
}: ListingCardMetaProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box
      as="div"
      data-mol-id={dataMolId}
      className={cm.cn(cm.flex({ align: 'center', gap: 'sm', wrap: 'wrap' }), className)}
    >
      {children}
    </Box>
  )
}

/**
 * Body of a `<ListingCard>` — title / subtitle / price / meta rows stacked, or
 * composed directly with `children` and {@link ListingCardTitle} /
 * {@link ListingCardSubtitle} / {@link ListingCardPrice} /
 * {@link ListingCardMeta}.
 * @param props - Component props (see {@link ListingCardBodyProps}).
 * @returns The rendered card body.
 */
export function ListingCardBody({
  children,
  title: titleProp,
  subtitle: subtitleProp,
  price: priceProp,
  meta: metaProp,
  className,
}: ListingCardBodyProps): JSX.Element {
  const title = slot(titleProp)
  const subtitle = slot(subtitleProp)
  const price = slot(priceProp)
  const meta = slot(metaProp)
  const content = slot(children)
  const hasChildren = content !== undefined
  const showTitle = !hasChildren || title !== undefined
  const cm = getClassMap()
  return (
    <Box as="div" className={cm.cn(cm.stack(1 as const), cm.sp('p', 3), className)}>
      {showTitle && (
        <Text as="h3" className={cm.cn(cm.textSize('base'), cm.fontWeight('semibold'))}>
          {title}
        </Text>
      )}
      {subtitle && (
        <Text as="p" className={cm.textSize('sm')}>
          {subtitle}
        </Text>
      )}
      {price && (
        <Text as="p" className={cm.cn(cm.textSize('lg'), cm.fontWeight('bold'))}>
          {price}
        </Text>
      )}
      {meta && (
        <Box as="div" className={cm.flex({ align: 'center', gap: 'sm', wrap: 'wrap' })}>
          {meta}
        </Box>
      )}
      {content}
    </Box>
  )
}
