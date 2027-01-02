/**
 * EmptyState component: shown when a list or section has no data.
 *
 * @module
 */

import {
  forwardRef,
  type ForwardRefExoticComponent,
  type PropsWithoutRef,
  type RefAttributes,
} from 'react'

import { slot } from '@molecule/app-react/render'
import { getClassMap } from '@molecule/app-ui'
import { Box, Text } from '@molecule/app-ui-react/elements'

import type { EmptyStateProps } from '../types.js'

/**
 * EmptyState component.
 *
 * Displays a centered placeholder with an optional icon, title, description,
 * and a primary action when a list or section has no content.
 */
export const EmptyState: ForwardRefExoticComponent<
  PropsWithoutRef<EmptyStateProps> & RefAttributes<HTMLDivElement>
> = forwardRef<HTMLDivElement, EmptyStateProps>(
  (
    {
      icon: iconProp,
      title,
      description,
      action: actionProp,
      children: childrenProp,
      className,
      style,
      testId,
      automationId,
    },
    ref,
  ) => {
    const icon = slot(iconProp)
    const action = slot(actionProp)
    const children = slot(childrenProp)
    const cm = getClassMap()

    return (
      <Box
        as="div"
        ref={ref}
        className={cm.cn(cm.emptyState, className)}
        webStyle={style}
        data-testid={testId}
        data-mol-id={automationId}
      >
        {icon ? (
          <Box as="div" className={cm.emptyStateIcon}>
            {icon}
          </Box>
        ) : null}
        {(title != null || children == null) && (
          <Text as="h2" className={cm.emptyStateTitle}>
            {title}
          </Text>
        )}
        {description ? (
          <Text as="p" className={cm.emptyStateDescription}>
            {description}
          </Text>
        ) : null}
        {action ? (
          <Box as="div" className={cm.emptyStateAction}>
            {action}
          </Box>
        ) : null}
        {children}
      </Box>
    )
  },
)

EmptyState.displayName = 'EmptyState'
