import type { JSX } from 'react'

import { getClassMap } from '@molecule/app-ui'
import { Box, Text } from '@molecule/app-ui-react/elements'

import type {
  IntegrationCardActionsProps,
  IntegrationCardBodyProps,
  IntegrationCardDescriptionProps,
  IntegrationCardIconProps,
  IntegrationCardTitleProps,
} from './IntegrationCard.js'

/**
 * Integration icon or logo.
 * @param props - Region content and styling.
 * @returns The rendered region.
 */
export function IntegrationCardIcon({
  children,
  className,
  dataMolId,
}: IntegrationCardIconProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box as="div" className={cm.cn(cm.shrink0, className)} data-mol-id={dataMolId}>
      {children}
    </Box>
  )
}

/**
 * Main content column.
 * @param props - Region content and styling.
 * @returns The rendered region.
 */
export function IntegrationCardBody({
  children,
  className,
  dataMolId,
}: IntegrationCardBodyProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box as="div" className={cm.cn(cm.flex1, cm.stack(2), className)} data-mol-id={dataMolId}>
      {children}
    </Box>
  )
}

/**
 * Integration heading.
 * @param props - Region content and styling.
 * @returns The rendered region.
 */
export function IntegrationCardTitle({
  children,
  className,
  dataMolId,
}: IntegrationCardTitleProps): JSX.Element {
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
 * Supporting description.
 * @param props - Region content and styling.
 * @returns The rendered region.
 */
export function IntegrationCardDescription({
  children,
  className,
  dataMolId,
}: IntegrationCardDescriptionProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Text as="p" className={cm.cn(cm.textSize('sm'), className)} data-mol-id={dataMolId}>
      {children}
    </Text>
  )
}

/**
 * Connection status and actions.
 * @param props - Region content and styling.
 * @returns The rendered region.
 */
export function IntegrationCardActions({
  children,
  className,
  dataMolId,
}: IntegrationCardActionsProps): JSX.Element {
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
