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
 * Centered placeholder with optional icon, `<h2>` title, description, and
 * action. Forwards root DOM attributes (`data-*`, `aria-*`, `id`, `role`) onto
 * the root `<div>`; explicit `automationId` (`data-mol-id`) and `testId`
 * (`data-testid`) take precedence over raw attributes.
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
      'data-testid': rawTestId,
      'data-mol-id': rawMolId,
      disabled: _disabled,
      ...rest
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
        {...rest}
        data-testid={testId ?? rawTestId}
        data-mol-id={automationId ?? rawMolId}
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
