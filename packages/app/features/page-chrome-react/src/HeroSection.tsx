import type { JSX, ReactNode } from 'react'

import { slot } from '@molecule/app-react/render'
import { getClassMap } from '@molecule/app-ui'
import { Box, Text } from '@molecule/app-ui-react/elements'

/** Props for {@link HeroSection}. */
export interface HeroSectionProps {
  /** Small eyebrow line above the headline. */
  eyebrow?: ReactNode
  /** Primary headline (optional when composing with `children`). */
  title?: ReactNode
  /** Supporting description. */
  description?: ReactNode
  /** Primary call-to-action. */
  primaryAction?: ReactNode
  /** Optional secondary call-to-action. */
  secondaryAction?: ReactNode
  /** Optional visual / illustration slot, positioned to the right at md+. */
  media?: ReactNode
  /** Composable children (e.g. `<HeroSectionContent>`, `<HeroSectionTitle>`, `<HeroSectionMedia>`). */
  children?: ReactNode
  /** Horizontal alignment — defaults to `start`. */
  align?: 'start' | 'center'
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link HeroSectionContent}. */
export interface HeroSectionContentProps {
  /** Horizontal alignment — defaults to `'start'`. */
  align?: 'start' | 'center'
  /** Column contents (e.g. eyebrow, title, description, actions). */
  children?: ReactNode
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link HeroSectionEyebrow}. */
export interface HeroSectionEyebrowProps {
  /** Eyebrow text or badge. */
  children?: ReactNode
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link HeroSectionTitle}. */
export interface HeroSectionTitleProps {
  /** Primary hero headline. */
  children?: ReactNode
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link HeroSectionDescription}. */
export interface HeroSectionDescriptionProps {
  /** Supporting hero copy. */
  children?: ReactNode
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link HeroSectionActions}. */
export interface HeroSectionActionsProps {
  /** Call-to-action controls. */
  children?: ReactNode
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link HeroSectionMedia}. */
export interface HeroSectionMediaProps {
  /** Visual / illustration content. */
  children?: ReactNode
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/**
 * Text column wrapper for composing a {@link HeroSection}.
 *
 * @param props - Component props (see {@link HeroSectionContentProps}).
 * @returns The rendered text column.
 */
export function HeroSectionContent({
  align = 'start',
  children,
  className,
  dataMolId,
}: HeroSectionContentProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box
      as="div"
      data-mol-id={dataMolId}
      className={cm.cn(
        cm.stack(4),
        cm.flex1,
        align === 'center' ? cm.textCenter : undefined,
        className,
      )}
    >
      {children}
    </Box>
  )
}

/**
 * Eyebrow line for composing a {@link HeroSection}.
 *
 * @param props - Component props (see {@link HeroSectionEyebrowProps}).
 * @returns The rendered eyebrow line.
 */
export function HeroSectionEyebrow({
  children,
  className,
  dataMolId,
}: HeroSectionEyebrowProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box
      as="div"
      data-mol-id={dataMolId}
      className={cm.cn(cm.textSize('sm'), cm.fontWeight('semibold'), className)}
    >
      {children}
    </Box>
  )
}

/**
 * Primary headline (`<h1>`) for composing a {@link HeroSection}.
 *
 * @param props - Component props (see {@link HeroSectionTitleProps}).
 * @returns The rendered headline.
 */
export function HeroSectionTitle({
  children,
  className,
  dataMolId,
}: HeroSectionTitleProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Text
      as="h1"
      data-mol-id={dataMolId}
      className={cm.cn(cm.textSize('4xl'), cm.fontWeight('bold'), className)}
    >
      {children}
    </Text>
  )
}

/**
 * Supporting description paragraph for composing a {@link HeroSection}.
 *
 * @param props - Component props (see {@link HeroSectionDescriptionProps}).
 * @returns The rendered description.
 */
export function HeroSectionDescription({
  children,
  className,
  dataMolId,
}: HeroSectionDescriptionProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Text
      as="p"
      data-mol-id={dataMolId}
      className={cm.cn(cm.textSize('lg'), cm.maxW('2xl'), className)}
    >
      {children}
    </Text>
  )
}

/**
 * Call-to-action row for composing a {@link HeroSection}.
 *
 * @param props - Component props (see {@link HeroSectionActionsProps}).
 * @returns The rendered action row.
 */
export function HeroSectionActions({
  children,
  className,
  dataMolId,
}: HeroSectionActionsProps): JSX.Element {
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
 * Media column wrapper for composing a {@link HeroSection}.
 *
 * @param props - Component props (see {@link HeroSectionMediaProps}).
 * @returns The rendered media column.
 */
export function HeroSectionMedia({
  children,
  className,
  dataMolId,
}: HeroSectionMediaProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box as="div" data-mol-id={dataMolId} className={cm.cn(cm.shrink0, className)}>
      {children}
    </Box>
  )
}

/**
 * Dashboard / landing hero. Text column on the left, optional media on
 * the right. Alignment defaults to `start` for dashboards; use
 * `align="center"` for marketing-style landing heroes.
 * @param props - Component props (see {@link HeroSectionProps}).
 */
export function HeroSection({
  eyebrow: eyebrowProp,
  title: titleProp,
  description: descriptionProp,
  primaryAction: primaryActionProp,
  secondaryAction: secondaryActionProp,
  media: mediaProp,
  children,
  align = 'start',
  className,
  dataMolId,
}: HeroSectionProps): JSX.Element {
  const eyebrow = slot(eyebrowProp)
  const title = slot(titleProp)
  const description = slot(descriptionProp)
  const primaryAction = slot(primaryActionProp)
  const secondaryAction = slot(secondaryActionProp)
  const media = slot(mediaProp)
  const extraChildren = slot(children)
  const hasLegacy =
    eyebrow !== undefined ||
    title !== undefined ||
    description !== undefined ||
    primaryAction !== undefined ||
    secondaryAction !== undefined ||
    media !== undefined
  const showLegacy = hasLegacy || extraChildren === undefined
  const cm = getClassMap()
  return (
    <Box
      as="section"
      data-mol-id={dataMolId}
      className={cm.cn(
        cm.flex({
          align: 'center',
          justify: showLegacy && media ? 'between' : 'start',
          gap: 'lg',
          wrap: 'wrap',
        }),
        cm.sp('py', 10),
        className,
      )}
    >
      {showLegacy && (
        <>
          <Box
            as="div"
            className={cm.cn(cm.stack(4), cm.flex1, align === 'center' ? cm.textCenter : undefined)}
          >
            {eyebrow && (
              <Box as="div" className={cm.cn(cm.textSize('sm'), cm.fontWeight('semibold'))}>
                {eyebrow}
              </Box>
            )}
            <Text as="h1" className={cm.cn(cm.textSize('4xl'), cm.fontWeight('bold'))}>
              {title}
            </Text>
            {description && (
              <Text as="p" className={cm.cn(cm.textSize('lg'), cm.maxW('2xl'))}>
                {description}
              </Text>
            )}
            {(primaryAction || secondaryAction) && (
              <Box as="div" className={cm.flex({ align: 'center', gap: 'sm', wrap: 'wrap' })}>
                {primaryAction}
                {secondaryAction}
              </Box>
            )}
          </Box>
          {media && (
            <Box as="div" className={cm.shrink0}>
              {media}
            </Box>
          )}
        </>
      )}
      {extraChildren}
    </Box>
  )
}
