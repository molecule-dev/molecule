/**
 * Badge component.
 *
 * @module
 */

import {
  forwardRef,
  type ForwardRefExoticComponent,
  type PropsWithoutRef,
  type RefAttributes,
} from 'react'

import { getClassMap } from '@molecule/app-ui'
import { Box, registerInline } from '@molecule/app-ui-react/elements'

import type { BadgeProps } from '../types.js'
import { rootProps } from '../utilities/rootProps.js'

/**
 * Badge component.
 */
export const Badge: ForwardRefExoticComponent<
  PropsWithoutRef<BadgeProps> & RefAttributes<HTMLSpanElement>
> = forwardRef<HTMLSpanElement, BadgeProps>(
  (
    {
      children,
      color = 'primary',
      variant: _variant = 'solid',
      size,
      rounded = true,
      className,
      style,
      testId,
      ...rest
    },
    ref,
  ) => {
    const cm = getClassMap()

    const badgeClasses = cm.cn(
      cm.badge({ variant: color, size }),
      !rounded && cm.badgeSquare,
      className,
    )

    return (
      // Every other declared prop (id, title, aria-*, data-*, automationId as data-mol-id,
      // the event handlers) reaches the span.
      <Box
        as="span"
        ref={ref}
        className={badgeClasses}
        webStyle={style}
        data-testid={testId}
        {...rootProps(rest)}
      >
        {children}
      </Box>
    )
  },
)

Badge.displayName = 'Badge'

// A badge sits in a line of text, as an inline-flex span does on the web.
registerInline(Badge, () => 'box')
