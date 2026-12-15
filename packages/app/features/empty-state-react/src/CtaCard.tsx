import type { JSX, ReactNode } from 'react'

import { slot } from '@molecule/app-react/render'
import { getClassMap } from '@molecule/app-ui'
import { Box, Text } from '@molecule/app-ui-react/elements'

/** Props for {@link CtaCard}. */
export interface CtaCardProps {
  /** Optional small eyebrow line above the title. */
  eyebrow?: ReactNode
  /** Primary heading (optional when composing with `children`). */
  title?: ReactNode
  /** Supporting copy. */
  description?: ReactNode
  /** Primary call-to-action. */
  action?: ReactNode
  /** Optional visual / illustration rendered at the top or side. */
  media?: ReactNode
  /** Composable children (e.g. `<CtaCardMedia>`, `<CtaCardBody>`, `<CtaCardTitle>`, `<CtaCardActions>`). */
  children?: ReactNode
  /** `'horizontal'` renders media beside text; `'vertical'` stacks them. Defaults to `'vertical'`. */
  layout?: 'vertical' | 'horizontal'
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
  /** Override outer wrapper classes. */
  className?: string
}

/** Props for {@link CtaCardMedia}. */
export interface CtaCardMediaProps {
  /** Visual / illustration content. */
  children?: ReactNode
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link CtaCardBody}. */
export interface CtaCardBodyProps {
  /** Card text and action content. */
  children?: ReactNode
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link CtaCardEyebrow}. */
export interface CtaCardEyebrowProps {
  /** Eyebrow label content. */
  children?: ReactNode
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link CtaCardTitle}. */
export interface CtaCardTitleProps {
  /** Heading content. */
  children?: ReactNode
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link CtaCardDescription}. */
export interface CtaCardDescriptionProps {
  /** Description copy. */
  children?: ReactNode
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link CtaCardActions}. */
export interface CtaCardActionsProps {
  /** Call-to-action controls. */
  children?: ReactNode
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/**
 * Media container for composing a {@link CtaCard}.
 *
 * @param props - Component props (see {@link CtaCardMediaProps}).
 */
export function CtaCardMedia({ children, className, dataMolId }: CtaCardMediaProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box as="div" data-mol-id={dataMolId} className={cm.cn(cm.shrink0, className)}>
      {children}
    </Box>
  )
}

/**
 * Body column container for composing a {@link CtaCard}.
 *
 * @param props - Component props (see {@link CtaCardBodyProps}).
 */
export function CtaCardBody({ children, className, dataMolId }: CtaCardBodyProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box as="div" data-mol-id={dataMolId} className={cm.cn(cm.flex1, cm.stack(2), className)}>
      {children}
    </Box>
  )
}

/**
 * Eyebrow label for composing a {@link CtaCard}.
 *
 * @param props - Component props (see {@link CtaCardEyebrowProps}).
 */
export function CtaCardEyebrow({
  children,
  className,
  dataMolId,
}: CtaCardEyebrowProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box
      as="div"
      data-mol-id={dataMolId}
      className={cm.cn(cm.textSize('xs'), cm.fontWeight('semibold'), className)}
    >
      {children}
    </Box>
  )
}

/**
 * Heading element (`<h3>`) for composing a {@link CtaCard}.
 *
 * @param props - Component props (see {@link CtaCardTitleProps}).
 */
export function CtaCardTitle({ children, className, dataMolId }: CtaCardTitleProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Text
      as="h3"
      data-mol-id={dataMolId}
      className={cm.cn(cm.textSize('xl'), cm.fontWeight('bold'), className)}
    >
      {children}
    </Text>
  )
}

/**
 * Description paragraph for composing a {@link CtaCard}.
 *
 * @param props - Component props (see {@link CtaCardDescriptionProps}).
 */
export function CtaCardDescription({
  children,
  className,
  dataMolId,
}: CtaCardDescriptionProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Text as="p" data-mol-id={dataMolId} className={className ? cm.cn(className) : undefined}>
      {children}
    </Text>
  )
}

/**
 * Call-to-action wrapper for composing a {@link CtaCard}.
 *
 * @param props - Component props (see {@link CtaCardActionsProps}).
 */
export function CtaCardActions({
  children,
  className,
  dataMolId,
}: CtaCardActionsProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box as="div" data-mol-id={dataMolId} className={cm.cn(cm.sp('mt', 2), className)}>
      {children}
    </Box>
  )
}

/**
 * A "soft sell" card used to promote a next-step action inside a page
 * body (e.g., "Connect your bank", "Invite teammates").
 *
 * Differs from `<EmptyState>` in being positioned in a list of cards
 * rather than filling the void. Supports a horizontal layout with the
 * media slot beside the text.
 * @param props - Component props (see {@link CtaCardProps}).
 */
export function CtaCard({
  eyebrow: eyebrowProp,
  title: titleProp,
  description: descriptionProp,
  action: actionProp,
  media: mediaProp,
  children,
  layout = 'vertical',
  dataMolId,
  className,
}: CtaCardProps): JSX.Element {
  const eyebrow = slot(eyebrowProp)
  const title = slot(titleProp)
  const description = slot(descriptionProp)
  const action = slot(actionProp)
  const media = slot(mediaProp)
  const extraChildren = slot(children)
  const cm = getClassMap()
  const direction = layout === 'horizontal' ? 'row' : 'col'
  const hasLegacy =
    media !== undefined ||
    eyebrow !== undefined ||
    title !== undefined ||
    description !== undefined ||
    action !== undefined
  const showLegacy = hasLegacy || extraChildren === undefined
  return (
    <Box
      as="section"
      data-mol-id={dataMolId}
      className={cm.cn(
        cm.flex({ direction, align: layout === 'horizontal' ? 'center' : 'stretch', gap: 'md' }),
        cm.sp('p', 6),
        className,
      )}
    >
      {showLegacy && (
        <>
          {media && (
            <Box as="div" className={cm.shrink0}>
              {media}
            </Box>
          )}
          <Box as="div" className={cm.cn(cm.flex1, cm.stack(2))}>
            {eyebrow && (
              <Box as="div" className={cm.cn(cm.textSize('xs'), cm.fontWeight('semibold'))}>
                {eyebrow}
              </Box>
            )}
            <Text as="h3" className={cm.cn(cm.textSize('xl'), cm.fontWeight('bold'))}>
              {titleProp}
            </Text>
            {descriptionProp && <Text as="p">{descriptionProp}</Text>}
            {action && (
              <Box as="div" className={cm.sp('mt', 2)}>
                {action}
              </Box>
            )}
          </Box>
        </>
      )}
      {extraChildren}
    </Box>
  )
}
