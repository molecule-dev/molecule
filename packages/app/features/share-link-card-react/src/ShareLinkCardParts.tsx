import type { JSX, ReactNode } from 'react'

import { getClassMap } from '@molecule/app-ui'
import { Box, Text } from '@molecule/app-ui-react/elements'

/** Props for {@link ShareLinkCardHeader}. */
export interface ShareLinkCardHeaderProps {
  /** Header content (e.g. title and description). */
  children?: ReactNode
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link ShareLinkCardTitle}. */
export interface ShareLinkCardTitleProps {
  /** Title content. */
  children?: ReactNode
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link ShareLinkCardDescription}. */
export interface ShareLinkCardDescriptionProps {
  /** Supporting copy. */
  children?: ReactNode
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link ShareLinkCardQr}. */
export interface ShareLinkCardQrProps {
  /** QR code content. */
  children?: ReactNode
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link ShareLinkCardFooter}. */
export interface ShareLinkCardFooterProps {
  /** Footer content (e.g. toggles or secondary actions). */
  children?: ReactNode
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/**
 * Header container for {@link ShareLinkCard} title and description.
 *
 * @param props - Component props (see {@link ShareLinkCardHeaderProps}).
 * @returns The rendered header element.
 */
export function ShareLinkCardHeader({
  children,
  className,
  dataMolId,
}: ShareLinkCardHeaderProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box as="header" className={cm.cn(cm.stack(1 as const), className)} data-mol-id={dataMolId}>
      {children}
    </Box>
  )
}

/**
 * Heading for {@link ShareLinkCard}.
 *
 * @param props - Component props (see {@link ShareLinkCardTitleProps}).
 * @returns The rendered title element.
 */
export function ShareLinkCardTitle({
  children,
  className,
  dataMolId,
}: ShareLinkCardTitleProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Text
      as="h3"
      className={cm.cn(cm.textSize('base'), cm.fontWeight('semibold'), className)}
      data-mol-id={dataMolId}
    >
      {children}
    </Text>
  )
}

/**
 * Supporting description text for {@link ShareLinkCard}.
 *
 * @param props - Component props (see {@link ShareLinkCardDescriptionProps}).
 * @returns The rendered description element.
 */
export function ShareLinkCardDescription({
  children,
  className,
  dataMolId,
}: ShareLinkCardDescriptionProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Text as="p" className={cm.cn(cm.textSize('sm'), className)} data-mol-id={dataMolId}>
      {children}
    </Text>
  )
}

/**
 * Centered container for a QR code inside {@link ShareLinkCard}.
 *
 * @param props - Component props (see {@link ShareLinkCardQrProps}).
 * @returns The rendered QR container element.
 */
export function ShareLinkCardQr({
  children,
  className,
  dataMolId,
}: ShareLinkCardQrProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box
      as="div"
      className={cm.cn(cm.flex({ align: 'center', justify: 'center' }), cm.sp('py', 2), className)}
      data-mol-id={dataMolId}
    >
      {children}
    </Box>
  )
}

/**
 * Footer row for {@link ShareLinkCard} controls or secondary actions.
 *
 * @param props - Component props (see {@link ShareLinkCardFooterProps}).
 * @returns The rendered footer row element.
 */
export function ShareLinkCardFooter({
  children,
  className,
  dataMolId,
}: ShareLinkCardFooterProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box
      as="div"
      className={cm.cn(cm.flex({ align: 'center', justify: 'between', gap: 'sm' }), className)}
      data-mol-id={dataMolId}
    >
      {children}
    </Box>
  )
}
