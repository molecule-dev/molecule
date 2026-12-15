import type { JSX, ReactNode } from 'react'

import { getClassMap } from '@molecule/app-ui'
import { Box } from '@molecule/app-ui-react/elements'

import { variantBackground } from './variantBackground.js'

/** Props for {@link NotificationDot}. */
export interface NotificationDotProps {
  /** Decorative content inside the dot. */
  children?: ReactNode
  /** When false, nothing is rendered. */
  visible?: boolean
  /** Color variant. */
  variant?: 'error' | 'warning' | 'info' | 'success' | 'neutral'
  /** Dot size (pixels). Defaults to 8. */
  size?: number
  /** Optional positioning — `'corner'` places absolutely at top-right of parent. */
  position?: 'inline' | 'corner'
  /** Extra classes. */
  className?: string
}

/**
 * Tiny unread / presence indicator. For counted badges use
 * `<NotificationBadge>`.
 * @param props - Component props (see {@link NotificationDotProps}).
 */
export function NotificationDot({
  children,
  visible = true,
  variant = 'error',
  size = 8,
  position = 'inline',
  className,
}: NotificationDotProps): JSX.Element | null {
  const cm = getClassMap()
  if (!visible) return null
  return (
    <Box
      as="span"
      aria-hidden
      className={cm.cn(cm.roundedFull, variantBackground(cm, variant), className)}
      webStyle={
        position === 'corner'
          ? { position: 'absolute', top: 2, right: 2, width: size, height: size }
          : { display: 'inline-block', width: size, height: size }
      }
    >
      {children}
    </Box>
  )
}
