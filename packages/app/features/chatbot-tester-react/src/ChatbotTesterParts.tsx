/**
 * Composable sub-components for {@link ChatbotTester}: bot-picker bar,
 * empty-state region, and error alert region.
 *
 * @module
 */

import type { JSX, ReactNode } from 'react'

import { getClassMap } from '@molecule/app-ui'
import { Box, Text } from '@molecule/app-ui-react/elements'

/** Props for {@link ChatbotTesterBotBar}. */
export interface ChatbotTesterBotBarProps {
  /** Bot picker bar contents. */
  children?: ReactNode
  /** Extra classes on the bot bar container. */
  className?: string
  /** Optional `data-mol-id` attribute. */
  dataMolId?: string
}

/** Top bar container for bot-selection controls in {@link ChatbotTester}. */
export function ChatbotTesterBotBar({
  children,
  className,
  dataMolId,
}: ChatbotTesterBotBarProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box
      as="div"
      data-mol-id={dataMolId}
      className={cm.cn(
        cm.flex({ align: 'center' }),
        cm.sp('px', 6),
        cm.sp('py', 3),
        cm.chatbotTesterBotBar,
        className,
      )}
    >
      {children}
    </Box>
  )
}

/** Props for {@link ChatbotTesterEmptyState}. */
export interface ChatbotTesterEmptyStateProps {
  /** Empty-state content displayed when no messages exist. */
  children?: ReactNode
  /** Extra classes on the empty-state wrapper. */
  className?: string
  /** Optional `data-mol-id` attribute. */
  dataMolId?: string
}

/** Centered empty-state region for {@link ChatbotTester}. */
export function ChatbotTesterEmptyState({
  children,
  className,
  dataMolId,
}: ChatbotTesterEmptyStateProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box
      as="div"
      data-mol-id={dataMolId}
      className={cm.cn(cm.flex1, cm.flex({ align: 'center', justify: 'center' }), className)}
    >
      {children}
    </Box>
  )
}

/** Props for {@link ChatbotTesterError}. */
export interface ChatbotTesterErrorProps {
  /** Error message content. */
  children?: ReactNode
  /** Extra classes on the alert paragraph. */
  className?: string
  /** Optional `data-mol-id` attribute. */
  dataMolId?: string
}

/** Error alert region for {@link ChatbotTester}. */
export function ChatbotTesterError({
  children,
  className,
  dataMolId,
}: ChatbotTesterErrorProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Text
      as="p"
      role="alert"
      data-mol-id={dataMolId}
      className={cm.cn(cm.textSize('sm'), cm.sp('px', 6), cm.sp('py', 2), cm.textError, className)}
    >
      {children}
    </Text>
  )
}
