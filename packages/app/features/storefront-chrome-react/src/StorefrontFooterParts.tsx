/**
 * Compound sub-components for {@link StorefrontFooter}.
 *
 * @module
 */

import type { JSX, ReactNode } from 'react'

import { getClassMap } from '@molecule/app-ui'
import { Box, Text } from '@molecule/app-ui-react/elements'

/** Props for {@link StorefrontFooterColumns}. */
export interface StorefrontFooterColumnsProps {
  /** Footer columns grid content. */
  children?: ReactNode
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link StorefrontFooterBrand}. */
export interface StorefrontFooterBrandProps {
  /** Brand column content (e.g. title and tagline). */
  children?: ReactNode
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link StorefrontFooterTitle}. */
export interface StorefrontFooterTitleProps {
  /** Brand title / logo mark content. */
  children?: ReactNode
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link StorefrontFooterTagline}. */
export interface StorefrontFooterTaglineProps {
  /** Tagline copy under the brand mark. */
  children?: ReactNode
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link StorefrontFooterColumn}. */
export interface StorefrontFooterColumnProps {
  /** Single footer link column content. */
  children?: ReactNode
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link StorefrontFooterColumnHeading}. */
export interface StorefrontFooterColumnHeadingProps {
  /** Heading for a footer link column. */
  children?: ReactNode
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link StorefrontFooterBottom}. */
export interface StorefrontFooterBottomProps {
  /** Bottom divider row content (e.g. copyright and legal links). */
  children?: ReactNode
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link StorefrontFooterCopyright}. */
export interface StorefrontFooterCopyrightProps {
  /** Copyright text content. */
  children?: ReactNode
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Multi-column grid wrapper for {@link StorefrontFooter}. */
export function StorefrontFooterColumns({
  children,
  className,
  dataMolId,
}: StorefrontFooterColumnsProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box
      as="div"
      className={cm.cn(
        cm.maxW('[1280px]'),
        cm.mxAuto,
        cm.sp('px', 6),
        cm.grid({ cols: 1, gap: 'xl' }),
        cm.storefrontChromeFooterColumns,
        className,
      )}
      data-mol-id={dataMolId}
    >
      {children}
    </Box>
  )
}

/** Brand column wrapper for {@link StorefrontFooter}. */
export function StorefrontFooterBrand({
  children,
  className,
  dataMolId,
}: StorefrontFooterBrandProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box
      as="div"
      className={cm.cn(cm.storefrontChromeFooterBrandCol, className)}
      data-mol-id={dataMolId}
    >
      {children}
    </Box>
  )
}

/** Brand mark heading block for {@link StorefrontFooter}. */
export function StorefrontFooterTitle({
  children,
  className,
  dataMolId,
}: StorefrontFooterTitleProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box
      as="div"
      className={cm.cn(
        cm.textSize('xl'),
        cm.sp('mb', 4),
        cm.storefrontChromeFooterBrand,
        className,
      )}
      data-mol-id={dataMolId}
    >
      {children}
    </Box>
  )
}

/** Tagline paragraph for {@link StorefrontFooter}. */
export function StorefrontFooterTagline({
  children,
  className,
  dataMolId,
}: StorefrontFooterTaglineProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Text
      as="p"
      className={cm.cn(cm.textSize('sm'), cm.storefrontChromeFooterTagline, className)}
      data-mol-id={dataMolId}
    >
      {children}
    </Text>
  )
}

/** Single column wrapper for {@link StorefrontFooter}. */
export function StorefrontFooterColumn({
  children,
  className,
  dataMolId,
}: StorefrontFooterColumnProps): JSX.Element {
  const cm = getClassMap()
  const merged = cm.cn(className)
  return (
    <Box as="div" className={merged || undefined} data-mol-id={dataMolId}>
      {children}
    </Box>
  )
}

/** Column heading for {@link StorefrontFooter}. */
export function StorefrontFooterColumnHeading({
  children,
  className,
  dataMolId,
}: StorefrontFooterColumnHeadingProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Text
      as="h4"
      className={cm.cn(
        cm.fontWeight('bold'),
        cm.sp('mb', 4),
        cm.textSize('sm'),
        cm.storefrontChromeFooterHeading,
        className,
      )}
      data-mol-id={dataMolId}
    >
      {children}
    </Text>
  )
}

/** Bottom divider row for {@link StorefrontFooter}. */
export function StorefrontFooterBottom({
  children,
  className,
  dataMolId,
}: StorefrontFooterBottomProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box
      as="div"
      className={cm.cn(
        cm.maxW('[1280px]'),
        cm.mxAuto,
        cm.sp('px', 6),
        cm.sp('pt', 12),
        cm.sp('mt', 12),
        cm.storefrontChromeFooterDivider,
        className,
      )}
      data-mol-id={dataMolId}
    >
      {children}
    </Box>
  )
}

/** Copyright paragraph for {@link StorefrontFooter}. */
export function StorefrontFooterCopyright({
  children,
  className,
  dataMolId,
}: StorefrontFooterCopyrightProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Text
      as="p"
      className={cm.cn(cm.textSize('sm'), cm.storefrontChromeFooterCopyright, className)}
      data-mol-id={dataMolId}
    >
      {children}
    </Text>
  )
}
