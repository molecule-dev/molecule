import type { JSX, ReactNode } from 'react'

import { getClassMap } from '@molecule/app-ui'
import { Button, Card } from '@molecule/app-ui-react'
import { Box, Text } from '@molecule/app-ui-react/elements'

/** Props for {@link DangerZoneSection}. */
export interface DangerZoneSectionProps {
  /** Section title. Optional when composing custom `children`. */
  title?: ReactNode
  /** Explanation of the destructive action. Optional when composing custom `children`. */
  description?: ReactNode
  /** Label on the action button (e.g. "Delete account"). Optional when composing custom `children`. */
  actionLabel?: ReactNode
  /** Called when the button is clicked. Optional when composing custom `children`. */
  onAction?: () => void
  /** When true, the button disables and shows a loading label. */
  loading?: boolean
  /** When true, the button is disabled without loading. */
  disabled?: boolean
  /** Additional content between description and button (e.g. a confirm-text input), or composed sub-components when legacy slot props are omitted. */
  children?: ReactNode
  /** Extra classes on the Card. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link DangerZoneSectionHeader}. */
export interface DangerZoneSectionHeaderProps {
  /** Header content (e.g. {@link DangerZoneSectionTitle} and {@link DangerZoneSectionDescription}). */
  children?: ReactNode
  /** Extra classes on the header element. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link DangerZoneSectionTitle}. */
export interface DangerZoneSectionTitleProps {
  /** Title content. */
  children?: ReactNode
  /** Extra classes on the heading element. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link DangerZoneSectionDescription}. */
export interface DangerZoneSectionDescriptionProps {
  /** Description content. */
  children?: ReactNode
  /** Extra classes on the paragraph element. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link DangerZoneSectionActions}. */
export interface DangerZoneSectionActionsProps {
  /** Action controls (e.g. destructive `<Button>`). */
  children?: ReactNode
  /** Extra classes on the actions row. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/**
 * Header region for a composed {@link DangerZoneSection}.
 * @param props - Component props (see {@link DangerZoneSectionHeaderProps}).
 */
export function DangerZoneSectionHeader({
  children,
  className,
  dataMolId,
}: DangerZoneSectionHeaderProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box as="header" data-mol-id={dataMolId} className={cm.cn(cm.stack(1 as const), className)}>
      {children}
    </Box>
  )
}

/**
 * Heading for a composed {@link DangerZoneSection}.
 * @param props - Component props (see {@link DangerZoneSectionTitleProps}).
 */
export function DangerZoneSectionTitle({
  children,
  className,
  dataMolId,
}: DangerZoneSectionTitleProps): JSX.Element {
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
 * Description text for a composed {@link DangerZoneSection}.
 * @param props - Component props (see {@link DangerZoneSectionDescriptionProps}).
 */
export function DangerZoneSectionDescription({
  children,
  className,
  dataMolId,
}: DangerZoneSectionDescriptionProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Text as="p" data-mol-id={dataMolId} className={cm.cn(cm.textSize('sm'), className)}>
      {children}
    </Text>
  )
}

/**
 * Right-aligned action row for a composed {@link DangerZoneSection}.
 * @param props - Component props (see {@link DangerZoneSectionActionsProps}).
 */
export function DangerZoneSectionActions({
  children,
  className,
  dataMolId,
}: DangerZoneSectionActionsProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box as="div" data-mol-id={dataMolId} className={cm.cn(cm.flex({ justify: 'end' }), className)}>
      {children}
    </Box>
  )
}

/**
 * Card-wrapped section for destructive actions — delete account,
 * reset data, revoke access. Uses the error/danger accent color and
 * puts the action on the right.
 * @param props - Component props (see {@link DangerZoneSectionProps}).
 */
export function DangerZoneSection({
  title,
  description,
  actionLabel,
  onAction,
  loading,
  disabled,
  children,
  className,
  dataMolId,
}: DangerZoneSectionProps): JSX.Element {
  const cm = getClassMap()
  const hasHeader = title !== undefined || description !== undefined
  const hasAction = actionLabel !== undefined || onAction !== undefined || loading === true
  return (
    <Card className={className} data-mol-id={dataMolId}>
      <Box as="div" className={cm.stack(3)}>
        {hasHeader && (
          <Box as="header" className={cm.stack(1 as const)}>
            <Text as="h3" className={cm.cn(cm.textSize('base'), cm.fontWeight('semibold'))}>
              {title}
            </Text>
            <Text as="p" className={cm.textSize('sm')}>
              {description}
            </Text>
          </Box>
        )}
        {children}
        {hasAction && (
          <Box as="div" className={cm.flex({ justify: 'end' })}>
            <Button variant="solid" color="error" onClick={onAction} disabled={disabled || loading}>
              {loading ? '…' : actionLabel}
            </Button>
          </Box>
        )}
      </Box>
    </Card>
  )
}
